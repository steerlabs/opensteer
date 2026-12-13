#include <Security/AuthorizationPlugin.h>
#include <Security/SecTask.h>
#include <Security/Security.h>
#include <bsm/audit.h>
#include <errno.h>
#include <os/log.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef OPENSTEER_TEAM_ID
#error "OPENSTEER_TEAM_ID must be compiled into the authorization plug-in"
#endif

#define OPENSTEER_SOCKET_PATH "/tmp/com.opensteer.locked-use/authorization.sock"
#define OPENSTEER_SERVICE_IDENTIFIER "com.opensteer.computer-use"
#define OPENSTEER_REQUEST "OPENSTEER_LOCKED_USE_V1\n"
#define OPENSTEER_ALLOW "ALLOW\n"

// Darwin's LOCAL_PEERPID / LOCAL_PEERTOKEN are kernel ABI values not exposed by
// every SDK's Swift/C module map. Keep them spelled out beside the tests.
#define OPENSTEER_SOL_LOCAL 0
#define OPENSTEER_LOCAL_PEERPID 0x002
#define OPENSTEER_LOCAL_PEERTOKEN 0x006

// Kernel code-signing status bits from <kern/cs_blobs.h> and <sys/codesign.h>.
#define OPENSTEER_CS_OPS_STATUS 0U
#define OPENSTEER_CS_VALID 0x00000001U
#define OPENSTEER_CS_ADHOC 0x00000002U
#define OPENSTEER_CS_RUNTIME 0x00010000U
#define OPENSTEER_CS_DEBUGGED 0x10000000U

// Exported by libSystem / Security.framework; reads the kernel-validated code
// signing state and team identifier from the peer's audit token without
// requiring filesystem read access to a user-private (0700) app bundle under
// _securityagent.
extern int csops_audittoken(
    pid_t pid, unsigned int ops, void *useraddr, size_t usersize, audit_token_t *token);
extern CFStringRef SecTaskCopyTeamIdentifier(SecTaskRef task, CFErrorRef *error);

static os_log_t opensteer_logger = NULL;

static void opensteer_init_log(void) {
  opensteer_logger =
      os_log_create("com.opensteer.computer-use.authorization-plugin", "authorization");
}

static os_log_t opensteer_log(void) {
  static pthread_once_t once = PTHREAD_ONCE_INIT;
  pthread_once(&once, opensteer_init_log);
  return opensteer_logger;
}

typedef struct {
  const AuthorizationCallbacks *callbacks;
} OpensteerPlugin;

typedef struct {
  OpensteerPlugin *plugin;
  AuthorizationEngineRef engine;
  pthread_mutex_t lock;
  int socket_fd;
  bool deactivated;
} OpensteerMechanism;

static bool opensteer_peer_is_service(int fd) {
  pid_t peer_pid = 0;
  socklen_t pid_size = (socklen_t)sizeof(peer_pid);
  audit_token_t token = {0};
  socklen_t size = (socklen_t)sizeof(token);
  if (getsockopt(fd, OPENSTEER_SOL_LOCAL, OPENSTEER_LOCAL_PEERPID, &peer_pid, &pid_size) != 0 ||
      pid_size != sizeof(peer_pid) || peer_pid <= 1 ||
      getsockopt(fd, OPENSTEER_SOL_LOCAL, OPENSTEER_LOCAL_PEERTOKEN, &token, &size) != 0 ||
      size != sizeof(token)) {
    os_log_error(opensteer_log(), "Failed to read peer audit token errno=%d", errno);
    return false;
  }

  uint32_t cs_status = 0;
  if (csops_audittoken(peer_pid, OPENSTEER_CS_OPS_STATUS, &cs_status, sizeof(cs_status), &token) !=
      0) {
    os_log_error(opensteer_log(), "Failed to read peer code-signing status errno=%d", errno);
    return false;
  }
  if ((cs_status & OPENSTEER_CS_VALID) == 0 || (cs_status & OPENSTEER_CS_ADHOC) != 0 ||
      (cs_status & OPENSTEER_CS_DEBUGGED) != 0 || (cs_status & OPENSTEER_CS_RUNTIME) == 0) {
    os_log_error(opensteer_log(), "Rejected peer code signing status=0x%x", cs_status);
    return false;
  }

  SecTaskRef task = SecTaskCreateWithAuditToken(kCFAllocatorDefault, token);
  if (task == NULL) {
    os_log_error(opensteer_log(), "SecTaskCreateWithAuditToken returned NULL");
    return false;
  }

  CFErrorRef error = NULL;
  CFStringRef identifier = SecTaskCopySigningIdentifier(task, &error);
  if (error != NULL) {
    CFRelease(error);
    error = NULL;
  }
  CFStringRef team = SecTaskCopyTeamIdentifier(task, &error);
  if (error != NULL) {
    CFRelease(error);
    error = NULL;
  }
  CFRelease(task);

  bool valid = identifier != NULL && team != NULL &&
               CFEqual(identifier, CFSTR(OPENSTEER_SERVICE_IDENTIFIER)) &&
               CFEqual(team, CFSTR(OPENSTEER_TEAM_ID));
  if (!valid) {
    os_log_error(opensteer_log(), "Rejected peer signing or team identity mismatch");
  }
  if (identifier != NULL) CFRelease(identifier);
  if (team != NULL) CFRelease(team);
  return valid;
}

static int opensteer_connect(void) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int one = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
  // Bound every manual / Touch ID unlock fallback tightly so a wedged helper
  // can never noticeably delay macOS screen unlock.
  struct timeval timeout = {.tv_sec = 0, .tv_usec = 500000};
  (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));

  struct sockaddr_un address = {0};
  address.sun_family = AF_UNIX;
  if (strlen(OPENSTEER_SOCKET_PATH) >= sizeof(address.sun_path)) {
    close(fd);
    return -1;
  }
  strlcpy(address.sun_path, OPENSTEER_SOCKET_PATH, sizeof(address.sun_path));
  if (connect(fd, (const struct sockaddr *)&address, sizeof(address)) != 0) {
    os_log_info(opensteer_log(), "Authorization socket unavailable errno=%d", errno);
    close(fd);
    return -1;
  }
  if (!opensteer_peer_is_service(fd)) {
    close(fd);
    return -1;
  }
  return fd;
}

static bool opensteer_write_all(int fd, const char *bytes, size_t length) {
  while (length > 0) {
    ssize_t written = write(fd, bytes, length);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) return false;
    bytes += written;
    length -= (size_t)written;
  }
  return true;
}

static bool opensteer_read_exact(int fd, char *bytes, size_t length) {
  size_t offset = 0;
  while (offset < length) {
    ssize_t count = read(fd, bytes + offset, length - offset);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return false;
    offset += (size_t)count;
  }
  return true;
}

static bool opensteer_authorize(OpensteerMechanism *mechanism) {
  int fd = opensteer_connect();
  if (fd < 0) return false;
  pthread_mutex_lock(&mechanism->lock);
  if (mechanism->deactivated) {
    pthread_mutex_unlock(&mechanism->lock);
    close(fd);
    return false;
  }
  mechanism->socket_fd = fd;
  pthread_mutex_unlock(&mechanism->lock);

  bool allowed = false;
  if (opensteer_write_all(fd, OPENSTEER_REQUEST, strlen(OPENSTEER_REQUEST))) {
    char response[sizeof(OPENSTEER_ALLOW) - 1] = {0};
    allowed = opensteer_read_exact(fd, response, sizeof(response)) &&
              memcmp(response, OPENSTEER_ALLOW, sizeof(response)) == 0;
  }

  pthread_mutex_lock(&mechanism->lock);
  if (mechanism->socket_fd == fd) mechanism->socket_fd = -1;
  bool deactivated = mechanism->deactivated;
  pthread_mutex_unlock(&mechanism->lock);
  close(fd);
  bool granted = allowed && !deactivated;
  os_log_info(opensteer_log(), "Authorization decision granted=%d deactivated=%d", granted ? 1 : 0,
              deactivated ? 1 : 0);
  return granted;
}

static OSStatus opensteer_plugin_destroy(AuthorizationPluginRef plugin_ref) {
  free(plugin_ref);
  return errAuthorizationSuccess;
}

static OSStatus opensteer_mechanism_create(
    AuthorizationPluginRef plugin_ref, AuthorizationEngineRef engine,
    AuthorizationMechanismId mechanism_id, AuthorizationMechanismRef *out_mechanism) {
  if (plugin_ref == NULL || engine == NULL || mechanism_id == NULL || out_mechanism == NULL ||
      strcmp(mechanism_id, "gate") != 0) {
    return errAuthorizationInternal;
  }
  OpensteerMechanism *mechanism = calloc(1, sizeof(*mechanism));
  if (mechanism == NULL) return errAuthorizationInternal;
  mechanism->plugin = (OpensteerPlugin *)plugin_ref;
  mechanism->engine = engine;
  mechanism->socket_fd = -1;
  if (pthread_mutex_init(&mechanism->lock, NULL) != 0) {
    free(mechanism);
    return errAuthorizationInternal;
  }
  *out_mechanism = mechanism;
  return errAuthorizationSuccess;
}

static OSStatus opensteer_mechanism_invoke(AuthorizationMechanismRef mechanism_ref) {
  OpensteerMechanism *mechanism = (OpensteerMechanism *)mechanism_ref;
  if (mechanism == NULL) return errAuthorizationInternal;
  AuthorizationResult result =
      opensteer_authorize(mechanism) ? kAuthorizationResultAllow : kAuthorizationResultDeny;
  return mechanism->plugin->callbacks->SetResult(mechanism->engine, result);
}

static OSStatus opensteer_mechanism_deactivate(AuthorizationMechanismRef mechanism_ref) {
  OpensteerMechanism *mechanism = (OpensteerMechanism *)mechanism_ref;
  if (mechanism == NULL) return errAuthorizationInternal;
  pthread_mutex_lock(&mechanism->lock);
  mechanism->deactivated = true;
  if (mechanism->socket_fd >= 0) shutdown(mechanism->socket_fd, SHUT_RDWR);
  pthread_mutex_unlock(&mechanism->lock);
  return mechanism->plugin->callbacks->DidDeactivate(mechanism->engine);
}

static OSStatus opensteer_mechanism_destroy(AuthorizationMechanismRef mechanism_ref) {
  OpensteerMechanism *mechanism = (OpensteerMechanism *)mechanism_ref;
  if (mechanism == NULL) return errAuthorizationSuccess;
  pthread_mutex_destroy(&mechanism->lock);
  free(mechanism);
  return errAuthorizationSuccess;
}

static const AuthorizationPluginInterface opensteer_interface = {
    .version = kAuthorizationPluginInterfaceVersion,
    .PluginDestroy = opensteer_plugin_destroy,
    .MechanismCreate = opensteer_mechanism_create,
    .MechanismInvoke = opensteer_mechanism_invoke,
    .MechanismDeactivate = opensteer_mechanism_deactivate,
    .MechanismDestroy = opensteer_mechanism_destroy,
};

OSStatus AuthorizationPluginCreate(
    const AuthorizationCallbacks *callbacks, AuthorizationPluginRef *out_plugin,
    const AuthorizationPluginInterface **out_interface) {
  if (callbacks == NULL || callbacks->SetResult == NULL || callbacks->DidDeactivate == NULL ||
      out_plugin == NULL || out_interface == NULL) {
    return errAuthorizationInternal;
  }
  OpensteerPlugin *plugin = calloc(1, sizeof(*plugin));
  if (plugin == NULL) return errAuthorizationInternal;
  plugin->callbacks = callbacks;
  *out_plugin = plugin;
  *out_interface = &opensteer_interface;
  return errAuthorizationSuccess;
}
