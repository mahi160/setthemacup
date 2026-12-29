import AppKit
import ApplicationServices
import IOKit.hidsystem

@MainActor
final class KeyboardCleaner: NSObject, NSApplicationDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let cleaningSeconds: TimeInterval = 60
    private var filter: (port: CFMachPort, source: CFRunLoopSource)?
    private var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let button = item.button else {
            NSApp.terminate(nil)
            return
        }
        button.target = self
        button.action = #selector(clicked(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        updateIcon()
    }

    @objc private func clicked(_ button: NSStatusBarButton) {
        if filter != nil {
            unlock()
        } else if let event = NSApp.currentEvent, event.type == .rightMouseUp {
            let menu = NSMenu()
            let quit = NSMenuItem(title: "Quit Keyboard Cleaner", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
            quit.target = NSApp
            menu.addItem(quit)
            NSMenu.popUpContextMenu(menu, with: event, for: button)
        } else {
            lock()
        }
    }

    private func lock() {
        guard AXIsProcessTrusted() else {
            // The SDK imports kAXTrustedCheckOptionPrompt as a mutable global in Swift 6.
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            return
        }

        let systemDefinedMask = CGEventMask(1) << NX_SYSDEFINED
        let mask = [CGEventType.keyDown, .keyUp, .flagsChanged].reduce(systemDefinedMask) {
            $0 | (CGEventMask(1) << $1.rawValue)
        }
        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
            eventsOfInterest: mask, callback: { _, type, event, context in
                switch type {
                case .keyDown, .keyUp, .flagsChanged:
                    return nil
                case _ where type.rawValue == UInt32(NX_SYSDEFINED):
                    // Volume, brightness and media keys arrive as auxiliary controls, not keyDown.
                    // Other system events (including auxiliary mouse buttons) must pass through.
                    if NSEvent(cgEvent: event)?.subtype.rawValue == Int16(NX_SUBTYPE_AUX_CONTROL_BUTTONS) {
                        return nil
                    }
                case .tapDisabledByTimeout, .tapDisabledByUserInput:
                    if let context {
                        let app = Unmanaged<KeyboardCleaner>.fromOpaque(context).takeUnretainedValue()
                        DispatchQueue.main.async { app.unlockIfTapDisabled() }
                    }
                default:
                    break
                }
                return Unmanaged.passUnretained(event)
            }, userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            let alert = NSAlert()
            alert.messageText = "Couldn’t disable the keyboard"
            alert.informativeText = "Check Keyboard Cleaner’s Accessibility permission in System Settings → Privacy & Security. If macOS also asks for Input Monitoring, allow it, then quit and reopen the app."
            NSApp.activate()
            alert.runModal()
            return
        }
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
            CFMachPortInvalidate(port)
            return
        }

        filter = (port, source)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        let timer = Timer(timeInterval: cleaningSeconds, target: self,
                          selector: #selector(cleaningTimeExpired(_:)), userInfo: nil, repeats: false)
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
        updateIcon()
    }

    private func unlockIfTapDisabled() {
        if let filter, !CGEvent.tapIsEnabled(tap: filter.port) { unlock() }
    }

    @objc private func cleaningTimeExpired(_ timer: Timer) {
        unlock()
    }

    private func unlock() {
        timer?.invalidate()
        timer = nil
        if let filter {
            CGEvent.tapEnable(tap: filter.port, enable: false)
            CFRunLoopSourceInvalidate(filter.source)
            CFMachPortInvalidate(filter.port)
            self.filter = nil
        }
        updateIcon()
    }

    func applicationWillTerminate(_ notification: Notification) {
        unlock()
    }

    private func updateIcon() {
        guard let button = item.button else { return }
        let locked = filter != nil
        let label = locked ? "Keyboard disabled — click to enable" : "Keyboard enabled — click to disable"
        button.image = NSImage(systemSymbolName: locked ? "lock.fill" : "keyboard",
                               accessibilityDescription: label)
        button.title = button.image == nil ? (locked ? "Off" : "On") : ""
        button.setAccessibilityLabel(label)
        button.toolTip = locked ? "\(label) (automatic unlock after \(Int(cleaningSeconds)) seconds)" : label
    }
}

let app = NSApplication.shared
let cleaner = KeyboardCleaner()
app.delegate = cleaner
app.run()
