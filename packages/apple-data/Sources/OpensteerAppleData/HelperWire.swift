// The providers speak in these values, so whoever imports the providers has them too. CocoaPods
// compiles both folders as one module, where there is nothing to import.
#if SWIFT_PACKAGE
  @_exported import OpensteerHelperWire
#endif
