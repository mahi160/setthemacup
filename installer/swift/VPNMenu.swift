// VPNMenu — the menu bar shield for `vpn`, FortiClient style. A click opens a menu: the
// status, "Connect to <gateway>" for every gateway in vpn-gateways ("Switch to" while
// connected: vpn disconnects first), Disconnect, Regional sites… (RegionsPanel), Show log.
// The same file ships in setthemacup (installer/swift, part of the menubar app) and in the
// fortivpn-sso agent skill (tray/, part of vpn-tray): keep the copies identical.
import AppKit

final class VPNMenu: NSObject, NSMenuDelegate {
  private enum State { case off, connecting, on }

  fileprivate static let home = FileManager.default.homeDirectoryForCurrentUser.path
  private static let vpnBin = "\(home)/.local/bin/vpn"
  private static let gateways = "\(home)/.config/setthemacup/vpn-gateways"
  /** Written by vpn on every connect */
  private static let lastGateway = "\(home)/.local/state/setthemacup/vpn-last"
  /** Same TMPDIR as a login shell, so `vpn status` in a terminal sees our connection (launchd may not set it) */
  private static let tempDir: String = {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX))
    return confstr(_CS_DARWIN_USER_TEMP_DIR, &buf, buf.count) > 0 ? String(cString: buf) : NSTemporaryDirectory()
  }()

  private let env: [String: String]
  private let quitTitle: String
  private var item: NSStatusItem?
  private var state = State.off
  /** `vpn status` output, or what we are doing */
  private var status = "vpn: disconnected"
  /** Gateway of the `vpn <name>` run in flight; a switch or Disconnect replaces it */
  private var pending: String?
  private var stopping = false
  /** The last traffic count, for the speed */
  private var sample: (bytesIn: UInt64, bytesOut: UInt64, time: Date)?
  /** "↓ 1.2 MB/s  ↑ 40 KB/s" between the last two counts */
  private var speed: String?
  /** The header's second line while the menu is open, updated in place */
  private weak var detailItem: NSMenuItem?
  private var updating = false
  private let regions = RegionsPanel()

  /** askpass: SUDO_ASKPASS for sudo without a terminal; prompt: its dialog text, if it reads one */
  init(askpass: String, prompt: String? = nil, quitTitle: String) {
    var e = ProcessInfo.processInfo.environment
    // launchd has no shell PATH; vpn needs openfortivpn / strongSwan from Homebrew
    e["PATH"] = "\(Self.home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    e["TMPDIR"] = Self.tempDir
    e["SUDO_ASKPASS"] = askpass
    if let prompt {
      e["SETTHEMACUP_ASKPASS_PROMPT"] = prompt
      e["SETTHEMACUP_ASKPASS_TITLE"] = "VPN"
    }
    env = e
    self.quitTitle = quitTitle
  }

  /** Adds the shield, if vpn and a gateways file exist */
  func start() {
    let fm = FileManager.default
    guard fm.isExecutableFile(atPath: Self.vpnBin), fm.fileExists(atPath: Self.gateways) else { return }
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let menu = NSMenu()
    menu.delegate = self
    menu.autoenablesItems = false
    item.menu = menu
    self.item = item
    draw()
    refresh()
    let timer = Timer(timeInterval: 3, repeats: true) { [weak self] _ in self?.refresh() }
    RunLoop.main.add(timer, forMode: .common)
  }

  // MARK: menu

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let (title, detail) = summary()
    menu.addItem(label(title, .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold), .labelColor))
    if let detail {
      let item = label(detail, .systemFont(ofSize: NSFont.smallSystemFontSize), .secondaryLabelColor)
      detailItem = item
      menu.addItem(item)
    }
    menu.addItem(.separator())

    // Picking another gateway while connected switches to it
    let current = state == .off ? nil : (pending ?? lastName())
    for name in gatewayNames() {
      let gateway = entry(Self.display(name), #selector(connectPicked(_:)), enabled: !stopping)
      gateway.representedObject = name
      gateway.state = name == current ? .on : .off
      menu.addItem(gateway)
    }
    menu.addItem(.separator())
    if state != .off {
      menu.addItem(entry(stopping ? "Disconnecting…" : "Disconnect", #selector(disconnect), enabled: !stopping))
    }
    // pyrite installs: setup recorded the clone `vpn update` pulls from
    if FileManager.default.fileExists(atPath: "\(Self.home)/.local/share/fortivpn-sso/source") {
      menu.addItem(entry(updating ? "Checking for Updates…" : "Check for Updates", #selector(update), enabled: !updating))
    }
    menu.addItem(entry("Regional Sites…", #selector(showRegions)))
    menu.addItem(entry("Show Log", #selector(showLog)))
    menu.addItem(.separator())
    menu.addItem(NSMenuItem(title: quitTitle, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
  }

  /** Header lines from `vpn status`: "Connected to Pune" and "Up 1h 5m · ↓ 1.2 MB/s ↑ 40 KB/s" */
  private func summary() -> (String, String?) {
    if let pending { return ("Connecting to \(Self.display(pending))…", "Finish the login in your browser") }
    let lines = status.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
    let first = lines.first ?? ""
    // "vpn: pune (host:port) connected, up 01:08"
    let name = Self.display(first.dropFirst(5).split(separator: " ").first.map(String.init) ?? "")
    switch state {
    case .off: return ("Not Connected", nil)
    case .connecting: return (first.contains("reconnecting") ? "Reconnecting to \(name)…" : "Connecting to \(name)…", nil)
    case .on:
      // Short, so the menu stays narrow; `vpn status` has the address and routes
      let uptime = first.components(separatedBy: ", up ").last.flatMap(Self.uptime)
      let detail = [uptime.map { "Up \($0)" }, speed].compactMap { $0 }.joined(separator: " · ")
      return ("Connected to \(name)", detail.isEmpty ? nil : detail)
    }
  }

  /** ps etime ([[dd-]hh:]mm:ss) as "3d 2h", "2h 5m" or "7m" */
  private static func uptime(_ etime: String) -> String? {
    let dayParts = etime.split(separator: "-")
    let days = dayParts.count == 2 ? Int(dayParts[0]) ?? 0 : 0
    let clock = (dayParts.last ?? "").split(separator: ":").compactMap { Int($0) }
    guard clock.count >= 2 else { return nil }
    let hours = clock.count == 3 ? clock[0] : 0
    let minutes = clock[clock.count - 2]
    if days > 0 { return "\(days)d \(hours)h" }
    return hours > 0 ? "\(hours)h \(minutes)m" : "\(minutes)m"
  }

  /** pune → Pune, ksa → KSA */
  private static func display(_ name: String) -> String {
    name.count <= 3 ? name.uppercased() : name.prefix(1).uppercased() + name.dropFirst()
  }

  /** A status line: shown, not clickable, in its own colour (a disabled item would be greyed) */
  private func label(_ text: String, _ font: NSFont, _ color: NSColor) -> NSMenuItem {
    let item = NSMenuItem(title: text, action: nil, keyEquivalent: "")
    item.attributedTitle = NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: color])
    item.isEnabled = false
    return item
  }

  /** A menu item calling us; no action: a status line */
  private func entry(_ title: String, _ action: Selector?, enabled: Bool = true) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.target = self
    item.isEnabled = action != nil && enabled
    return item
  }

  @objc private func connectPicked(_ sender: NSMenuItem) {
    // The checked gateway is already the connection
    guard let name = sender.representedObject as? String, !stopping, sender.state == .off else { return }
    pending = name
    state = .connecting
    status = "vpn: connecting to \(name) (finish the login in your browser)"
    draw()
    run([Self.vpnBin, name]) { [weak self] code, out in
      // A switch or Disconnect since: that run reports instead
      guard let self, self.pending == name else { return }
      self.pending = nil
      if code != 0 {
        let lines = out.split(separator: "\n").map(String.init)
        self.notify(lines.first { $0.hasPrefix("vpn:") } ?? lines.last ?? "connection failed")
      }
      self.refresh()
    }
  }

  @objc private func disconnect() {
    guard !stopping else { return }
    stopping = true
    pending = nil
    run([Self.vpnBin, "stop"]) { [weak self] _, _ in
      self?.stopping = false
      self?.refresh()
    }
  }

  /** An update restarts this app, and setup says when it's done */
  @objc private func update() {
    updating = true
    run([Self.vpnBin, "update"]) { [weak self] code, out in
      self?.updating = false
      let last = out.split(separator: "\n").last.map(String.init)
      if code != 0 || last == "vpn: up to date" { self?.notify(last ?? "update failed") }
    }
  }

  @objc private func showRegions() { regions.show() }

  @objc private func showLog() {
    run(["/usr/bin/open", "-t", "\(Self.tempDir)setthemacup-vpn/log"]) { _, _ in }
  }

  // MARK: state

  private func refresh() {
    run([Self.vpnBin, "status"]) { [weak self] code, out in
      // A connect in flight keeps its own line: the old gateway's status means nothing
      guard let self, self.pending == nil else { return }
      if code != 0 {
        self.state = .off
      } else {
        self.state = out.split(separator: "\n").first?.contains(" connected,") == true ? .on : .connecting
      }
      self.status = out.trimmingCharacters(in: .whitespacesAndNewlines)
      self.measure()
      self.draw()
      // An open menu: refresh its header line in place
      if let item = self.detailItem, let detail = self.summary().1 {
        item.attributedTitle = NSAttributedString(string: detail, attributes: item.attributedTitle?.attributes(at: 0, effectiveRange: nil) ?? [:])
      }
    }
  }

  /**
   * Tunnel throughput from `traffic` ("<bytes in> <bytes out>"), which vpn's root side
   * rewrites every 3 s. Its modification time is the clock: two reads of one write are no
   * new sample.
   */
  private func measure() {
    let path = "\(Self.tempDir)setthemacup-vpn/traffic"
    guard state == .on,
          let time = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date,
          -time.timeIntervalSinceNow < 15,
          let counts = try? String(contentsOfFile: path, encoding: .utf8).split(separator: " ").compactMap({ UInt64($0.trimmingCharacters(in: .whitespacesAndNewlines)) }),
          counts.count == 2 else {
      sample = nil
      speed = nil
      return
    }
    if let last = sample, time == last.time { return }
    // Counters that went down (a rekeyed SA, a new tunnel): start over
    if let last = sample, counts[0] >= last.bytesIn, counts[1] >= last.bytesOut {
      let seconds = time.timeIntervalSince(last.time)
      speed = "↓ \(Self.rate(Double(counts[0] - last.bytesIn) / seconds)) ↑ \(Self.rate(Double(counts[1] - last.bytesOut) / seconds))"
    }
    sample = (counts[0], counts[1], time)
  }

  private static func rate(_ bytesPerSecond: Double) -> String {
    switch bytesPerSecond {
    case ..<1_000: "\(Int(bytesPerSecond)) B/s"
    case ..<1_000_000: "\(Int(bytesPerSecond / 1_000)) KB/s"
    default: String(format: "%.1f MB/s", bytesPerSecond / 1_000_000)
    }
  }

  private func draw() {
    guard let button = item?.button else { return }
    let (symbol, label) = switch state {
    case .on: ("lock.shield.fill", "VPN connected")
    case .connecting: ("lock.shield", "VPN connecting")
    case .off: ("shield.slash", "VPN disconnected")
    }
    let image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
    image?.isTemplate = true
    button.image = image
    button.appearsDisabled = state == .connecting
    button.toolTip = summary().0
  }

  private func lastName() -> String {
    (try? String(contentsOfFile: Self.lastGateway, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  private func gatewayNames() -> [String] {
    let text = (try? String(contentsOfFile: Self.gateways, encoding: .utf8)) ?? ""
    return text.split(separator: "\n").compactMap { line in
      let name = line.split(whereSeparator: \.isWhitespace).first.map(String.init)
      return name.flatMap { $0.hasPrefix("#") ? nil : $0 }
    }
  }

  private func notify(_ message: String) {
    let quoted = message.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    run(["/usr/bin/osascript", "-e", "display notification \"\(quoted)\" with title \"vpn\""]) { _, _ in }
  }

  private func run(_ args: [String], done: @escaping (Int32, String) -> Void) {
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
}

/**
 * Regional sites panel: the domains in vpn-regions with a checkbox each, Select All,
 * Deselect All, and a field to add one. Every change rewrites the file; the connection
 * applies it within seconds (see `vpn regions` for the file format).
 */
final class RegionsPanel: NSObject {
  private static let file = "\(VPNMenu.home)/.config/setthemacup/vpn-regions"
  private static let header = """
    # Regional sites through the VPN: `vpn regions`, or "Regional sites…" in the menu bar.
    # One domain per line, covering its subdomains. A leading # turns it off.

    """

  private var entries: [(name: String, on: Bool)] = []
  private var window: NSPanel?
  private let list = NSStackView()
  private let field = NSTextField()

  func show() {
    entries = Self.load()
    if window == nil { build() }
    reload()
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
  }

  /** Lowercased domain, or nil; a leading *. is dropped. Same rule as `vpn` (it feeds scutil) */
  private static func domain(_ text: String) -> String? {
    var name = text.trimmingCharacters(in: .whitespaces).lowercased()
    if name.hasPrefix("*.") { name.removeFirst(2) }
    return name.range(of: "^[a-z0-9-]+(\\.[a-z0-9-]+)+$", options: .regularExpression) != nil ? name : nil
  }

  private static func load() -> [(name: String, on: Bool)] {
    let text = (try? String(contentsOfFile: file, encoding: .utf8)) ?? ""
    var seen = Set<String>()
    return text.split(separator: "\n").compactMap { raw in
      let line = raw.trimmingCharacters(in: .whitespaces)
      let on = !line.hasPrefix("#")
      guard let name = domain(on ? line : String(line.dropFirst())), seen.insert(name).inserted else { return nil }
      return (name, on)
    }
  }

  private func save() {
    let text = Self.header + entries.map { ($0.on ? "" : "#") + $0.name + "\n" }.joined()
    // Atomic: the connection reads it every few seconds
    do { try text.write(toFile: Self.file, atomically: true, encoding: .utf8) } catch { NSSound.beep() }
  }

  private func build() {
    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 420),
                        styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
    panel.title = "Regional sites"
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.minSize = NSSize(width: 300, height: 280)

    let note = NSTextField(wrappingLabelWithString: "Checked sites and their subdomains use the VPN.")
    note.textColor = .secondaryLabelColor

    list.orientation = .vertical
    list.alignment = .leading
    list.spacing = 6
    list.translatesAutoresizingMaskIntoConstraints = false
    let document = FlippedView()
    document.translatesAutoresizingMaskIntoConstraints = false
    document.addSubview(list)
    let scroll = NSScrollView()
    scroll.hasVerticalScroller = true
    scroll.borderType = .bezelBorder
    scroll.documentView = document
    scroll.setContentHuggingPriority(.defaultLow, for: .vertical)
    NSLayoutConstraint.activate([
      document.topAnchor.constraint(equalTo: scroll.contentView.topAnchor),
      document.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor),
      document.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
      list.topAnchor.constraint(equalTo: document.topAnchor, constant: 8),
      list.leadingAnchor.constraint(equalTo: document.leadingAnchor, constant: 8),
      list.trailingAnchor.constraint(equalTo: document.trailingAnchor, constant: -8),
      list.bottomAnchor.constraint(equalTo: document.bottomAnchor, constant: -8),
      scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 140),
    ])

    field.placeholderString = "example.eu"
    field.target = self
    field.action = #selector(add)
    let addRow = NSStackView(views: [field, NSButton(title: "Add", target: self, action: #selector(add))])

    let buttons = NSStackView()
    buttons.setViews([NSButton(title: "Select All", target: self, action: #selector(selectAll)),
                      NSButton(title: "Deselect All", target: self, action: #selector(deselectAll))], in: .leading)

    let root = NSStackView(views: [note, scroll, addRow, buttons])
    root.orientation = .vertical
    root.alignment = .leading
    root.spacing = 10
    root.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
    panel.contentView = root
    for view in [note, scroll, addRow, buttons] {
      view.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -32).isActive = true
    }
    panel.center()
    window = panel
  }

  private func reload() {
    list.arrangedSubviews.forEach { $0.removeFromSuperview() }
    for (index, entry) in entries.enumerated() {
      let box = NSButton(checkboxWithTitle: entry.name, target: self, action: #selector(toggle(_:)))
      box.tag = index
      box.state = entry.on ? .on : .off
      let remove = NSButton(image: NSImage(systemSymbolName: "minus.circle", accessibilityDescription: "Remove \(entry.name)")!,
                            target: self, action: #selector(remove(_:)))
      remove.isBordered = false
      remove.contentTintColor = .secondaryLabelColor
      remove.toolTip = "Remove"
      remove.tag = index
      let row = NSStackView()
      row.setViews([box], in: .leading)
      row.setViews([remove], in: .trailing)
      list.addArrangedSubview(row)
      row.widthAnchor.constraint(equalTo: list.widthAnchor).isActive = true
    }
    if entries.isEmpty {
      list.addArrangedSubview(NSTextField(labelWithString: "No regional sites yet."))
    }
  }

  @objc private func toggle(_ sender: NSButton) {
    entries[sender.tag].on = sender.state == .on
    save()
  }

  @objc private func remove(_ sender: NSButton) {
    entries.remove(at: sender.tag)
    save()
    reload()
  }

  @objc private func add() {
    guard let name = Self.domain(field.stringValue) else { return NSSound.beep() }
    if let index = entries.firstIndex(where: { $0.name == name }) {
      entries[index].on = true
    } else {
      entries.append((name, true))
    }
    field.stringValue = ""
    save()
    reload()
  }

  @objc private func selectAll() { setAll(true) }
  @objc private func deselectAll() { setAll(false) }

  private func setAll(_ on: Bool) {
    for index in entries.indices { entries[index].on = on }
    save()
    reload()
  }
}

/** Top-down layout for the scroll view's content */
private final class FlippedView: NSView {
  override var isFlipped: Bool { true }
}
