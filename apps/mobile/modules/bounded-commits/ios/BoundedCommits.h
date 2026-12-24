#import <Foundation/Foundation.h>

/**
 * React Native saves a screen update by trying until nothing else changed the screen meanwhile, with
 * no limit (`ShadowTree::commit`). An animation changes the screen on every frame, so while one runs
 * and a try takes longer than a frame, the JavaScript thread never gets out: the app still draws, and
 * nothing answers a tap.
 *
 * `preventShadowTreeCommitExhaustion` is React Native's own end to that: after three failed tries it
 * holds the screen still for the fourth. Releases have it off. Everything else stays as React Native
 * releases it. This goes once React Native has it on.
 *
 * What runs in that fourth try must never wait for the main thread, which may be waiting for it.
 * Android is left as it is for that reason: there the try also mounts, under a lock
 * (`FabricMountingManager::commitMutex_`) that the main thread holds while it runs view commands,
 * whose events can make an animation commit.
 *
 * Called on the main thread before React Native starts, once its own flags are in place.
 */
FOUNDATION_EXPORT void OpensteerBoundReactCommits(void);
