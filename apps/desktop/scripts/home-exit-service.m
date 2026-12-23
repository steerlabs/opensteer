// Loaded in signed Electron main only. The caller supplies no plist or paths.
#import <Foundation/Foundation.h>
#import <ServiceManagement/ServiceManagement.h>
#include <node_api.h>

static napi_value service(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1;
    napi_value action;
    char command[16] = {};
    if (napi_get_cb_info(env, info, &argc, &action, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_string_utf8(env, action, command, sizeof(command), NULL) != napi_ok) {
      napi_throw_type_error(env, NULL, "Missing operation");
      return NULL;
    }
    SMAppService *job = [SMAppService daemonServiceWithPlistName:@"com.opensteer.home-exit.plist"];
    NSError *error = nil;
    if (!strcmp(command, "enable")) {
      if (job.status == SMAppServiceStatusNotRegistered) [job registerAndReturnError:&error];
      if (job.status == SMAppServiceStatusRequiresApproval) [SMAppService openSystemSettingsLoginItems];
    } else if (!strcmp(command, "remove")) {
      if (job.status != SMAppServiceStatusNotRegistered) [job unregisterAndReturnError:&error];
    } else if (strcmp(command, "status")) {
      napi_throw_type_error(env, NULL, "Unknown operation");
      return NULL;
    }
    if (error) {
      napi_throw_error(env, NULL, "Service management unavailable");
      return NULL;
    }
    const char *state = job.status == SMAppServiceStatusEnabled ? "approved" :
                        job.status == SMAppServiceStatusRequiresApproval ? "pending" : "off";
    napi_value output;
    napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &output);
    return output;
  }
}
static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "service", NAPI_AUTO_LENGTH, service, NULL, &fn);
  return fn;
}
NAPI_MODULE(home_exit_service, init)
