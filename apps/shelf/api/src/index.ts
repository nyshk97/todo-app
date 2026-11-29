import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Bindings } from "./lib/db";
import { todayJST } from "./lib/db";
import { materializeRecurring } from "./lib/recurrence";
import { moveDueBacklog } from "./lib/dueBacklog";
import { auth } from "./middleware/auth";
import projects from "./routes/projects";
import sections from "./routes/sections";
import tasks from "./routes/tasks";
import comments from "./routes/comments";
import attachments from "./routes/attachments";

const app = new Hono<{ Bindings: Bindings }>();

app.use("*", cors());

// リクエストごとの所要時間ログ（Workers Logs で遅延調査に使う）
app.use("*", async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  console.log(
    JSON.stringify({
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      status: c.res.status,
      ms,
    })
  );
});

app.get("/", (c) => c.json({ status: "ok" }));

app.use("/projects/*", auth);
app.use("/sections", auth);
app.use("/sections/*", auth);
app.use("/tasks/*", auth);
app.use("/comments/*", auth);
app.use("/attachments/*", auth);

app.route("/", projects);
app.route("/", sections);
app.route("/", tasks);
app.route("/", comments);
app.route("/", attachments);

/** 片方が落ちても、もう片方は走らせる */
async function runDaily(env: Bindings, today: string) {
  try {
    await materializeRecurring(env, today);
  } catch (e) {
    console.error(JSON.stringify({ cron: "recurring", error: String(e) }));
  }
  try {
    await moveDueBacklog(env, today);
  } catch (e) {
    console.error(JSON.stringify({ cron: "dueBacklog", error: String(e) }));
  }
}

export default {
  fetch: app.fetch,
  // 毎朝 JST 5:00（wrangler.toml の crons）に、期日が来た Recurring のタスクを Shelf へ複製し、
  // 期日が来た Backlog のタスクを Shelf へ移す。どちらも Shelf の先頭の位置を読んで書くので、並べずに順に走らせる
  async scheduled(_controller: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(runDaily(env, todayJST()));
  },
} satisfies ExportedHandler<Bindings>;
