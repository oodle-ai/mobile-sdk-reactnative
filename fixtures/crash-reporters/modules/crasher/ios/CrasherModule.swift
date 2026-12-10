import ExpoModulesCore
import Foundation

public class CrasherModule: Module {
  public func definition() -> ModuleDefinition {
    Name("Crasher")
    // Each fault runs on the main queue, outside the module call, so that
    // React Native cannot catch it.
    Function("crash") { (kind: String) in
      DispatchQueue.main.async {
        switch kind {
        case "segv":
          let p = UnsafeMutablePointer<Int>(bitPattern: 0x10)!
          p.pointee = 1
        case "trap":
          fatalError("Fixture Swift trap")
        case "abort":
          abort()
        case "objc":
          NSException(name: NSExceptionName("FixtureObjCException"), reason: "Fixture uncaught Objective-C exception", userInfo: nil).raise()
        default:
          break
        }
      }
    }
    Function("block") { (ms: Int) in
      DispatchQueue.main.async { Thread.sleep(forTimeInterval: Double(ms) / 1000.0) }
    }
  }
}
