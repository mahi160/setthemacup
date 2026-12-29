# Keyboard Cleaner

A macOS 14+ menu bar app for wiping down your keyboard. Click the keyboard icon to block normal typing, then click the lock icon to restore it. The mouse and trackpad keep working. Typing is restored automatically after 60 seconds. To quit, unlock first, then right-click the icon and choose **Quit Keyboard Cleaner**.

On the first click, grant **Keyboard Cleaner** access in **System Settings → Privacy & Security → Accessibility**, then click the icon again. Quit and reopen the app if the permission change hasn't taken effect. The app discards keyboard events without recording them. The filter also covers brightness, volume, and media keys delivered as macOS auxiliary controls. This is not a hardware lock: the power button and protected macOS input can bypass it.

## Build locally

From this directory, with Apple's Command Line Tools installed:

```sh
app="$HOME/Applications/Keyboard Cleaner.app"
mkdir -p "$app/Contents/MacOS" &&
  cp Info.plist "$app/Contents/Info.plist" &&
  swiftc -swift-version 6 -target "$(uname -m)-apple-macosx14.0" main.swift \
    -o "$app/Contents/MacOS/KeyboardCleaner" &&
  codesign --force --sign - "$app" &&
  open "$app"
```

Quit the app before rebuilding. macOS may ask you to grant Accessibility again after a rebuild.
