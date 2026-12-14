# Expo module entry point loaded by ExpoModulesPackageList.
-keep class com.opensteer.display.PhoneDisplayModule {
  public <init>();
  public expo.modules.kotlin.modules.ModuleDefinitionData definition();
}

# ExpoView subclasses instantiated via reflection and their EventDispatcher properties.
-keep class com.opensteer.display.* extends expo.modules.kotlin.views.ExpoView {
  public <init>(android.content.Context, expo.modules.kotlin.AppContext);
  expo.modules.kotlin.viewevent.ViewEventDelegate *;
  expo.modules.kotlin.viewevent.ViewEventCallback *;
  static final kotlin.reflect.KProperty[] $$delegatedProperties;
}

# Expo Record inputs (FramePacket, FrameMetadata) and Pika introspection providers.
-keep class com.opensteer.display.** implements expo.modules.kotlin.records.Record {
  public <init>(...);
  <fields>;
  public *** get*(...);
  public void set*(...);
}
-keep class com.opensteer.display.** implements io.github.expo.pika.PIntrospectionProvider {
  *;
}
-keep class com.opensteer.display.** implements io.github.expo.pika.PPropertyAccessor {
  *;
}
