#ifndef OPENSTEER_AUTHORIZATION_EXECUTE_SHIM_H
#define OPENSTEER_AUTHORIZATION_EXECUTE_SHIM_H

#include <Security/Authorization.h>
#include <stdio.h>

OSStatus OpensteerAuthorizationExecuteWithPrivileges(
    AuthorizationRef authorization, const char *tool, char *const *arguments,
    FILE **communications_pipe);

OSStatus OpensteerAuthorizationCopyPrivilegedReference(AuthorizationRef *authorization);

#endif
