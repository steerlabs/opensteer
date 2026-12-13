#include "AuthorizationExecuteShim.h"

OSStatus OpensteerAuthorizationExecuteWithPrivileges(
    AuthorizationRef authorization, const char *tool, char *const *arguments,
    FILE **communications_pipe) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  OSStatus status = AuthorizationExecuteWithPrivileges(
      authorization, tool, 0, arguments, communications_pipe);
#pragma clang diagnostic pop
  return status;
}

OSStatus OpensteerAuthorizationCopyPrivilegedReference(AuthorizationRef *authorization) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  OSStatus status = AuthorizationCopyPrivilegedReference(authorization, 0);
#pragma clang diagnostic pop
  return status;
}
