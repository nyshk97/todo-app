#!/usr/bin/env python3
"""ショートカット「マイリスト」を作って署名する。

  音声入力（日本語）→ capture の POST /capture → 返事の message を表示（Siri から呼べば読み上げ）

  python3 apps/capture/shortcut/build-shortcut.py --out <出力先.shortcut>   （mise run capture:shortcut）

- 秘密は apps/capture/api/.env の CAPTURE_SECRET（git 管理外）から読む。--secret-file で値だけのファイルも渡せる。
  コマンド引数・リポジトリには載せない。出力したファイルには秘密が入るので、取り込んだら消す
- mini で取り込めば iCloud で iPhone に同期される（iPhone を触らなくてよい。2026-11-19 に確認）
- --test-text を付けると、音声入力の代わりにその文を送るテスト版を作る（mac で `shortcuts run` して確かめる用）
- 署名は `shortcuts sign --mode anyone`（mac の /usr/bin/shortcuts）
"""
import argparse
import os
import plistlib
import subprocess
import sys
import tempfile
import uuid

ENV_FILE = os.path.join(os.path.dirname(__file__), "..", "api", ".env")
URL = "https://capture-api.d0ne1s-todo.workers.dev/capture"


def text(s):
    return {"Value": {"string": s}, "WFSerializationType": "WFTextTokenString"}


def token(output_uuid, output_name):
    """前のアクションの出力だけを入れた文字列"""
    return {
        "Value": {
            "string": "￼",
            "attachmentsByRange": {
                "{0, 1}": {"OutputUUID": output_uuid, "Type": "ActionOutput", "OutputName": output_name}
            },
        },
        "WFSerializationType": "WFTextTokenString",
    }


def variable(output_uuid, output_name):
    return {
        "Value": {"OutputUUID": output_uuid, "Type": "ActionOutput", "OutputName": output_name},
        "WFSerializationType": "WFTextTokenAttachment",
    }


def dictionary(items):
    """items: [(キー, 値の WFTextTokenString)]"""
    return {
        "Value": {
            "WFDictionaryFieldValueItems": [
                {"WFItemType": 0, "WFKey": text(k), "WFValue": v} for k, v in items
            ]
        },
        "WFSerializationType": "WFDictionaryFieldValue",
    }


def action(identifier, params):
    return {"WFWorkflowActionIdentifier": identifier, "WFWorkflowActionParameters": params}


def build(secret, test_text=None):
    said, device, response, message = (str(uuid.uuid4()).upper() for _ in range(4))

    if test_text is None:
        said_action = action(
            "is.workflow.actions.dictatetext",
            {"UUID": said, "WFSpeechLanguage": "ja-JP"},
        )
        said_name = "Dictated Text"
    else:
        said_action = action("is.workflow.actions.gettext", {"UUID": said, "WFTextActionText": test_text})
        said_name = "Text"

    actions = [
        said_action,
        # 入口の記録用（Apple Watch / iPhone）
        action("is.workflow.actions.getdevicedetails", {"UUID": device, "WFDeviceDetail": "Device Model"}),
        action(
            "is.workflow.actions.downloadurl",
            {
                "UUID": response,
                "WFURL": URL,
                "WFHTTPMethod": "POST",
                "ShowHeaders": True,
                "WFHTTPHeaders": dictionary([("Authorization", text(f"Bearer {secret}"))]),
                "WFHTTPBodyType": "JSON",
                "WFJSONValues": dictionary(
                    [
                        ("text", token(said, said_name)),
                        ("source", token(device, "Device Model")),
                    ]
                ),
            },
        ),
        action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": message,
                "WFInput": variable(response, "Contents of URL"),
                "WFDictionaryKey": "message",
                "WFGetDictionaryValueType": "Value",
            },
        ),
        action("is.workflow.actions.showresult", {"Text": token(message, "Dictionary Value")}),
    ]

    return {
        "WFWorkflowClientVersion": "3000.0.4",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4292093695, "WFWorkflowIconGlyphNumber": 59446},
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": [],
        # 「Apple Watch に表示」
        "WFWorkflowTypes": ["WatchKit"],
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowActions": actions,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--secret-file", help="値だけのファイル。省くと apps/capture/api/.env の CAPTURE_SECRET")
    ap.add_argument("--out", required=True, help="署名済みの .shortcut の出力先（ファイル名がショートカットの名前になる）")
    ap.add_argument("--test-text")
    args = ap.parse_args()

    if args.secret_file:
        secret = open(args.secret_file).read().strip()
    else:
        secret = ""
        for line in open(ENV_FILE):
            if line.startswith("CAPTURE_SECRET="):
                secret = line.split("=", 1)[1].strip().strip('"').strip("'")
    if len(secret) < 32:
        sys.exit("CAPTURE_SECRET が短すぎます")

    with tempfile.TemporaryDirectory() as d:
        unsigned = os.path.join(d, "unsigned.shortcut")
        with open(unsigned, "wb") as f:
            plistlib.dump(build(secret, args.test_text), f, fmt=plistlib.FMT_BINARY)
        subprocess.run(
            ["/usr/bin/shortcuts", "sign", "--mode", "anyone", "--input", unsigned, "--output", args.out],
            check=True,
        )
    os.chmod(args.out, 0o600)
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
