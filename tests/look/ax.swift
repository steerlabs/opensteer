import ApplicationServices
import Foundation
// ax PID dump | ax PID press NAME : the window's own names, as a screen reader hears them
let a = CommandLine.arguments
let app = AXUIElementCreateApplication(pid_t(a[1])!)
func get(_ e: AXUIElement, _ k: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, k as CFString, &v) == .success ? v : nil
}
if a[2] == "dump" { print("trusted \(AXIsProcessTrusted())") }
let set = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
if a[2] == "dump" { print("manual accessibility \(set.rawValue)") }
Thread.sleep(forTimeInterval: 1.5)
var seen = 0
func walk(_ e: AXUIElement, _ depth: Int, _ visit: (AXUIElement, String, String) -> Bool) -> Bool {
  seen += 1
  if seen > 6000 || depth > 60 { return false }
  let role = get(e, kAXRoleAttribute) as? String ?? "?"
  let name = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
    .compactMap { get(e, $0) as? String }.first { !$0.isEmpty } ?? ""
  if visit(e, role, name) { return true }
  for child in (get(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
    if walk(child, depth + 1, visit) { return true }
  }
  return false
}
if a[2] == "dump" {
  for w in (get(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
    _ = walk(w, 0) { _, role, name in
      if !name.isEmpty { print("\(role) | \(name.prefix(140))") }
      return false
    }
  }
  print("elements \(seen)")
} else {
  var done = false
  for w in (get(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] where !done {
    done = walk(w, 0) { e, role, name in
      guard name == a[3], role == "AXButton" || role == "AXLink" else { return false }
      print("press \(name): \(AXUIElementPerformAction(e, kAXPressAction as CFString).rawValue)")
      return true
    }
  }
  if !done { print("no \(a[3])"); exit(1) }
}
