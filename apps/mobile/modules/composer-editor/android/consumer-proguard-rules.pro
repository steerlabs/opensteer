# Expo module entry point loaded by ExpoModulesPackageList.
-keep class com.opensteer.composereditor.ComposerEditorModule {
  public <init>();
  public expo.modules.kotlin.modules.ModuleDefinitionData definition();
}

# ExpoView instantiated by reflection and EventDispatcher delegated property metadata.
-keep class com.opensteer.composereditor.ComposerEditorView {
  public <init>(android.content.Context, expo.modules.kotlin.AppContext);
  expo.modules.kotlin.viewevent.ViewEventDelegate *;
  expo.modules.kotlin.viewevent.ViewEventCallback *;
  static final kotlin.reflect.KProperty[] $$delegatedProperties;
}
