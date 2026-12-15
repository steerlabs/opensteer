# Expo module entry point loaded by ExpoModulesPackageList.
-keep class com.opensteer.phonebrowser.PhoneBrowserModule {
  public <init>();
  public expo.modules.kotlin.modules.ModuleDefinitionData definition();
}

# Manifest-registered ContentProvider instantiated at process startup.
-keep class com.opensteer.phonebrowser.PhoneBrowserStartupProvider {
  public <init>();
}

# ExpoView subclasses instantiated via reflection and their EventDispatcher properties.
-keep class com.opensteer.phonebrowser.* extends expo.modules.kotlin.views.ExpoView {
  public <init>(android.content.Context, expo.modules.kotlin.AppContext);
  expo.modules.kotlin.viewevent.ViewEventDelegate *;
  expo.modules.kotlin.viewevent.ViewEventCallback *;
  static final kotlin.reflect.KProperty[] $$delegatedProperties;
}

# Expo Record inputs (no-arg construction + @Field accessors) and Pika introspection providers.
-keep class com.opensteer.phonebrowser.** implements expo.modules.kotlin.records.Record {
  public <init>(...);
  <fields>;
  public *** get*(...);
  public void set*(...);
}
-keep class com.opensteer.phonebrowser.** implements io.github.expo.pika.PIntrospectionProvider {
  *;
}
-keep class com.opensteer.phonebrowser.** implements io.github.expo.pika.PPropertyAccessor {
  *;
}
