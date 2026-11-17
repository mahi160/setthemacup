// menubar — two status items: VPN (click toggles `vpn`) and a cup (click toggles `caffeinate -s -d`).
// Usage: menubar <repo>   (started at login by the com.setthemacup.menubar LaunchAgent)
import AppKit

let home = FileManager.default.homeDirectoryForCurrentUser.path
let repo = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "\(home)/.setup"
let vpnBin = "\(home)/.local/bin/vpn"
let gateways = "\(home)/.config/setthemacup/vpn-gateways"
/** Written by bin/vpn on every connect */
let lastGateway = "\(home)/.local/state/setthemacup/vpn-last"
/** `vpn default`: the gateway marked `default` in vpn-gateways, else the first one */
let defaultGateway = "default"

/** Same TMPDIR as a login shell, so `vpn status` in a terminal sees our connection (launchd may not set it). */
func userTempDir() -> String {
  var buf = [CChar](repeating: 0, count: Int(PATH_MAX))
  return confstr(_CS_DARWIN_USER_TEMP_DIR, &buf, buf.count) > 0 ? String(cString: buf) : NSTemporaryDirectory()
}

let env: [String: String] = {
  var e = ProcessInfo.processInfo.environment
  // launchd has no shell PATH; vpn needs openfortivpn from Homebrew
  e["PATH"] = "\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  e["TMPDIR"] = userTempDir()
  // No terminal: sudo asks through this dialog
  e["SUDO_ASKPASS"] = "\(repo)/installer/src/lib/askpass"
  e["SETTHEMACUP_ASKPASS_PROMPT"] = "vpn needs your password to change routes and DNS."
  return e
}()

func run(_ args: [String], done: @escaping (Int32, String) -> Void) {
  let p = Process()
  let out = Pipe()
  p.executableURL = URL(fileURLWithPath: args[0])
  p.arguments = Array(args.dropFirst())
  p.environment = env
  p.standardInput = FileHandle.nullDevice
  p.standardOutput = out
  p.standardError = out
  p.terminationHandler = { p in
    let text = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    DispatchQueue.main.async { done(p.terminationStatus, text) }
  }
  do { try p.run() } catch { done(-1, "\(error)") }
}

func notify(_ message: String) {
  let quoted = message.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
  run(["/usr/bin/osascript", "-e", "display notification \"\(quoted)\" with title \"vpn\""]) { _, _ in }
}

func gatewayNames() -> [String] {
  let text = (try? String(contentsOfFile: gateways, encoding: .utf8)) ?? ""
  return text.split(separator: "\n").compactMap { line in
    let name = line.split(whereSeparator: \.isWhitespace).first.map(String.init)
    return name.flatMap { $0.hasPrefix("#") ? nil : $0 }
  }
}

/** Right-click (or ctrl-click) opens the item's menu instead of toggling */
func isMenuClick() -> Bool {
  guard let e = NSApp.currentEvent else { return false }
  return e.type == .rightMouseUp || e.modifierFlags.contains(.control)
}

func popUp(_ menu: NSMenu, _ item: NSStatusItem?) {
  guard let button = item?.button else { return }
  menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height + 4), in: button)
}

func symbol(_ name: String, _ label: String) -> NSImage? {
  let image = NSImage(systemSymbolName: name, accessibilityDescription: label)
  image?.isTemplate = true
  return image
}

enum VPNState { case off, connecting, on }

final class App: NSObject, NSApplicationDelegate {
  var vpnItem: NSStatusItem?
  var cupItem: NSStatusItem!
  var vpnState = VPNState.off
  var connecting = false
  var stopping = false
  var caffeinate: Process?

  func applicationDidFinishLaunching(_ note: Notification) {
    cupItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    cupItem.button?.target = self
    cupItem.button?.action = #selector(cupClicked)
    cupItem.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    drawCup()

    let fm = FileManager.default
    if fm.isExecutableFile(atPath: vpnBin) && fm.fileExists(atPath: gateways) {
      let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
      item.button?.target = self
      item.button?.action = #selector(vpnClicked)
      item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
      vpnItem = item
      drawVPN("vpn: disconnected")
      refreshVPN()
      Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.refreshVPN() }
    }
  }

  func quitItem() -> NSMenuItem {
    NSMenuItem(title: "Quit menu bar items", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
  }

  // MARK: caffeinate

  @objc func cupClicked() {
    guard isMenuClick() else { return toggleCaffeinate() }
    let menu = NSMenu()
    menu.addItem(quitItem())
    popUp(menu, cupItem)
  }

  func toggleCaffeinate() {
    if let p = caffeinate {
      p.terminate()
      caffeinate = nil
    } else {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
      // -w: caffeinate exits with this app, so a crash never leaves the Mac awake
      p.arguments = ["-s", "-d", "-w", String(getpid())]
      p.terminationHandler = { [weak self] q in
        DispatchQueue.main.async {
          guard let self, self.caffeinate === q else { return }
          self.caffeinate = nil
          self.drawCup()
        }
      }
      do {
        try p.run()
        caffeinate = p
      } catch {
        NSLog("caffeinate: \(error)")
      }
    }
    drawCup()
  }

  func drawCup() {
    let on = caffeinate != nil
    cupItem.button?.image = symbol(on ? "cup.and.saucer.fill" : "cup.and.saucer", "caffeinate")
    cupItem.button?.toolTip = on ? "Awake (caffeinate -s -d); click to allow sleep" : "Click to keep the Mac awake"
  }

  // MARK: vpn

  @objc func vpnClicked() {
    guard isMenuClick() else { return toggleVPN() }
    let menu = NSMenu()
    if vpnState == .off {
      let last = lastName()
      for name in gatewayNames() {
        let item = NSMenuItem(title: name, action: #selector(connectPicked(_:)), keyEquivalent: "")
        item.target = self
        item.state = name == last ? .on : .off
        menu.addItem(item)
      }
    } else {
      let item = NSMenuItem(title: "Disconnect", action: #selector(disconnectPicked), keyEquivalent: "")
      item.target = self
      item.isEnabled = !stopping
      menu.addItem(item)
    }
    menu.addItem(.separator())
    menu.addItem(quitItem())
    popUp(menu, vpnItem)
  }

  @objc func connectPicked(_ sender: NSMenuItem) { connect(sender.title) }
  @objc func disconnectPicked() { stop() }

  func lastName() -> String {
    (try? String(contentsOfFile: lastGateway, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  func toggleVPN() {
    if vpnState == .off {
      let last = lastName()
      connect(last.isEmpty ? defaultGateway : last)
    } else {
      // Connected, or a login still pending: stop cancels both
      stop()
    }
  }

  func connect(_ gateway: String) {
    guard vpnState == .off, !stopping else { return }
    connecting = true
    vpnState = .connecting
    drawVPN("vpn: connecting to \(gateway) (finish the login in your browser)")
    run([vpnBin, gateway]) { [weak self] code, out in
      self?.connecting = false
      if code != 0 {
        let lines = out.split(separator: "\n").map(String.init)
        notify(lines.first { $0.hasPrefix("vpn:") } ?? lines.last ?? "connection failed")
      }
      self?.refreshVPN()
    }
  }

  func stop() {
    guard !stopping else { return }
    stopping = true
    run([vpnBin, "stop"]) { [weak self] _, _ in
      self?.stopping = false
      self?.refreshVPN()
    }
  }

  func refreshVPN() {
    run([vpnBin, "status"]) { [weak self] code, out in
      guard let self else { return }
      let line = out.split(separator: "\n").first.map(String.init) ?? ""
      if code != 0 {
        // A connect in flight has no pid file for its first moments
        self.vpnState = self.connecting ? .connecting : .off
      } else {
        self.vpnState = line.contains(" connected,") ? .on : .connecting
      }
      self.drawVPN(out.trimmingCharacters(in: .whitespacesAndNewlines))
    }
  }

  func drawVPN(_ tip: String) {
    guard let button = vpnItem?.button else { return }
    switch vpnState {
    case .on: button.image = symbol("lock.shield.fill", "VPN connected")
    case .connecting: button.image = symbol("lock.shield", "VPN connecting")
    case .off: button.image = symbol("shield.slash", "VPN disconnected")
    }
    button.appearsDisabled = vpnState == .connecting
    button.toolTip = tip
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = App()
app.delegate = delegate
app.run()
