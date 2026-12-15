# Expo module entry point loaded by ExpoModulesPackageList.
# Note: kotlinx-serialization-core ships its own consumer rules, and this module
# uses JsonObject/JsonPrimitive ASTs plus direct BouncyCastle Ed25519 classes
# (no @Serializable or reflective JCA provider lookup).
-keep class com.opensteer.phoneconnection.PhoneConnectionModule {
  public <init>();
  public expo.modules.kotlin.modules.ModuleDefinitionData definition();
}
