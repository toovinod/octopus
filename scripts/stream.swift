// Run with the isolated local bundle described in docs/internals/baseline.md.
import AppKit
import WebKit

let app = NSApplication.shared
class Results: NSObject, WKScriptMessageHandler {
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    if message.name == "pace", let delay = message.body as? Double {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay / 1000) {
        message.webView?.evaluateJavaScript("window.advance()")
      }
      return
    }
    guard let json = message.body as? String, json.hasPrefix("[") else {
      print("Stream measurement failed")
      exit(1)
    }
    print(json)
    exit(0)
  }
}

guard CommandLine.arguments.count == 2 else { fatalError("Expected a local benchmark bundle") }
let bundle = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
let config = WKWebViewConfiguration()
config.preferences.inactiveSchedulingPolicy = .none
config.websiteDataStore = .nonPersistent()
config.userContentController.add(Results(), name: "results")
config.userContentController.add(Results(), name: "pace")
config.userContentController.addUserScript(WKUserScript(source: bundle, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 768, height: 800), configuration: config)
view.loadHTMLString("<!doctype html><body></body>", baseURL: nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 70) {
  print("Stream measurement timed out")
  exit(1)
}
app.run()
