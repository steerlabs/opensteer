# Expo module entry point loaded by ExpoModulesPackageList.
-keep class com.opensteer.notificationpreview.NotificationPreviewModule {
  public <init>();
  public expo.modules.kotlin.modules.ModuleDefinitionData definition();
}

# Manifest-registered FirebaseMessagingService subclass instantiated by Android.
-keep class com.opensteer.notificationpreview.OpensteerFirebaseMessagingService {
  public <init>();
  public void onMessageReceived(com.google.firebase.messaging.RemoteMessage);
}
