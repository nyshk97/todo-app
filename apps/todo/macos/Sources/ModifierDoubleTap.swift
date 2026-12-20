import Foundation

/// 修飾キー1つの2回押しの判定。キーの並びだけを受け取る。
/// 2回目に押したときに成立する。間にほかのキー・ほかの修飾キーが入ったら1回目を取り消す
/// （⌥Cを続けて2回押したときなどに誤って開かないようにするため）
struct ModifierDoubleTap {
    /// 右Shift = 60、右Option = 61
    let keyCode: UInt16
    /// デバイスごとの修飾キーのフラグ（NX_DEVICERSHIFTKEYMASK = 0x4、NX_DEVICERALTKEYMASK = 0x40）
    let deviceMask: UInt
    var maxInterval: TimeInterval = 0.3

    /// 左右のControl・Shift・Command・Optionのデバイスごとのフラグを全部合わせたもの
    private static let allDeviceMasks: UInt = 0x207F

    private var lastPress: TimeInterval = 0
    private var wasDown = false

    init(keyCode: UInt16, deviceMask: UInt) {
        self.keyCode = keyCode
        self.deviceMask = deviceMask
    }

    /// 修飾キーではないキーが押された
    mutating func cancel() {
        lastPress = 0
    }

    /// flagsChangedの中身を渡す。2回押しが成立したらtrue
    mutating func handleFlagsChanged(keyCode: UInt16, flags: UInt, timestamp: TimeInterval) -> Bool {
        guard keyCode == self.keyCode else {
            lastPress = 0
            return false
        }
        let isDown = flags & deviceMask != 0
        defer { wasDown = isDown }
        guard isDown, !wasDown else { return false }

        // ほかの修飾キーと一緒に押されているなら、ただのタップではない
        if flags & Self.allDeviceMasks & ~deviceMask != 0 {
            lastPress = 0
            return false
        }
        if timestamp - lastPress < maxInterval {
            lastPress = 0
            return true
        }
        lastPress = timestamp
        return false
    }
}
