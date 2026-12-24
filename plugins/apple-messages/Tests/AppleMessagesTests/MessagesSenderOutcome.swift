import Foundation

import MacPluginKit
import OpensteerAppleData

@testable import AppleMessagesKit

func messagesSendOutcome(_ ending: OsascriptOutcome) -> HelperError? {
  do {
    try MessagesSender.check(ending)
    return nil
  } catch {
    return error as? HelperError
  }
}
