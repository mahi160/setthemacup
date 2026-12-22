// menubar — two status items: the VPN shield (VPNMenu.swift) and a cup with automatic and
// manual keep-awake modes.
// Usage: menubar <repo>   (started at login by the com.setthemacup.menubar LaunchAgent)
import AppKit

let home = FileManager.default.homeDirectoryForCurrentUser.path
let repo = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "\(home)/.setup"

func symbol(_ name: String, _ label: String) -> NSImage? {
  let image = NSImage(systemSymbolName: name, accessibilityDescription: label)
  image?.isTemplate = true
  return image
}

enum CaffeinateMode: String, CaseIterable {
  case automatic = "Automatic"
  case alwaysOn = "Always On"
  case alwaysOff = "Always Off"
}

let caffeinateModeKey = "caffeinateMode"

final class App: NSObject, NSApplicationDelegate {
  var cupItem: NSStatusItem!
  // No terminal: sudo asks through this dialog
  let vpn = VPNMenu(
    askpass: "\(repo)/installer/src/lib/askpass",
    prompt: "Enter your Mac login password so VPN can set up the secure tunnel and DNS.\n\nShown when Touch ID is cancelled or not set up.",
    quitTitle: "Quit"
  )
  var caffeinate: Process?
  var mode = UserDefaults.standard.string(forKey: caffeinateModeKey).flatMap(CaffeinateMode.init(rawValue:)) ?? .automatic
  let piActivity = PiActivity(
    directory: URL(fileURLWithPath: "\(home)/.local/state/setthemacup/pi-activity"),
    bootTime: PiActivity.systemBootTime()
  )

  func applicationDidFinishLaunching(_ note: Notification) {
    cupItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let cupMenu = NSMenu()
    for choice in CaffeinateMode.allCases {
      let item = NSMenuItem(title: choice.rawValue, action: #selector(selectCaffeinateMode(_:)), keyEquivalent: "")
      item.target = self
      cupMenu.addItem(item)
    }
    cupMenu.addItem(.separator())
    cupMenu.addItem(quitItem())
    cupItem.menu = cupMenu
    refreshCaffeinate()
    let timer = Timer(timeInterval: 2, repeats: true) { [weak self] _ in self?.refreshCaffeinate() }
    RunLoop.main.add(timer, forMode: .common)

    vpn.start()
  }

  func quitItem() -> NSMenuItem {
    NSMenuItem(title: "Quit menu bar items", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
  }

  // MARK: caffeinate

  @objc func selectCaffeinateMode(_ sender: NSMenuItem) {
    guard let choice = CaffeinateMode(rawValue: sender.title) else { return }
    mode = choice
    UserDefaults.standard.set(choice.rawValue, forKey: caffeinateModeKey)
    refreshCaffeinate()
  }

  func refreshCaffeinate() {
    let activity = piActivity.status()
    let flags: [String]?
    switch mode {
    case .automatic: flags = activity == .idle ? nil : ["-i"]
    case .alwaysOn: flags = ["-s", "-d"]
    case .alwaysOff: flags = nil
    }
    setCaffeinate(flags.map { $0 + ["-w", String(getpid())] })

    for item in cupItem.menu?.items ?? [] where item.action == #selector(selectCaffeinateMode(_:)) {
      item.state = item.title == mode.rawValue ? .on : .off
    }
    let on = caffeinate?.isRunning == true
    let icon: String
    let label: String
    switch mode {
    case .automatic:
      icon = on ? "cup.and.saucer.fill" : "cup.and.saucer"
      switch activity {
      case .idle: label = "Automatic: sleep allowed"
      case _ where !on: label = "Automatic: couldn’t keep Mac awake"
      case .working: label = "Automatic: Pi is working"
      case .cooldown: label = "Automatic: Pi cooldown (15 minutes)"
      }
    case .alwaysOn:
      icon = on ? "sun.max.fill" : "sun.max"
      label = on ? "Always On: Mac and display kept awake" : "Always On: couldn’t keep Mac awake"
    case .alwaysOff:
      icon = "moon.zzz"
      label = "Always Off: sleep allowed"
    }
    if let button = cupItem.button, button.toolTip != label {
      button.image = symbol(icon, label)
      button.toolTip = label
    }
  }

  func setCaffeinate(_ arguments: [String]?) {
    if let current = caffeinate {
      if current.isRunning && current.arguments == arguments { return }
      if current.isRunning { current.terminate() }
      caffeinate = nil
    }
    guard let arguments else { return }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
    // -w: caffeinate exits with this app, so a crash never leaves the Mac awake.
    process.arguments = arguments
    do {
      try process.run()
      caffeinate = process
    } catch {
      NSLog("caffeinate: \(error)")
    }
  }
}

@main
struct MenuBar {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = App()
    app.delegate = delegate
    app.run()
  }
}
