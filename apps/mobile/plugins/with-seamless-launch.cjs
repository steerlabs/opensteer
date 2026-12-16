const { withMod } = require("expo/config-plugins");

const IMAGE_ID = "EXPO-SplashScreen";
const SPLASH_IMAGES = new Set(["SplashScreen", "SplashScreenLegacy", "SplashScreenLogo"]);

function hexToSrgb(hex) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(hex);
  if (!match) {
    throw new Error(`withSeamlessLaunch: expected #RRGGBB backgroundColor, got "${hex}".`);
  }
  const channel = (value) => (parseInt(value, 16) / 255).toFixed(16);
  return {
    red: channel(match[1]),
    green: channel(match[2]),
    blue: channel(match[3]),
  };
}

/**
 * Make iOS's launch storyboard a solid background without a centered logo.
 *
 * When `expo-splash-screen` is configured without `image`, its storyboard mod
 * removes the image view but skips two details: it leaves the template's
 * `systemBackgroundColor` on the container instead of `SplashScreenBackground`,
 * and its resource-index guard drops `SplashScreenLogo` only when its index is
 * non-zero. Running this plugin before `expo-splash-screen` puts this mod after
 * `expo-splash-screen`'s storyboard transform and before the base mod writes XML.
 */
function withoutSplashLogo(storyboard, backgroundColor) {
  const rgb = hexToSrgb(backgroundColor);
  const mainView =
    storyboard.document?.scenes?.[0]?.scene?.[0]?.objects?.[0]?.viewController?.[0]?.view?.[0];
  if (!mainView) {
    throw new Error("withSeamlessLaunch: SplashScreen.storyboard is missing its root view.");
  }

  if (mainView.subviews?.[0]?.imageView) {
    mainView.subviews[0].imageView = mainView.subviews[0].imageView.filter(
      (view) => view.$?.id !== IMAGE_ID && !SPLASH_IMAGES.has(view.$?.image),
    );
    if (mainView.subviews[0].imageView.length === 0) {
      delete mainView.subviews[0].imageView;
    }
  }

  if (mainView.constraints?.[0]?.constraint) {
    mainView.constraints[0].constraint = mainView.constraints[0].constraint.filter(
      (constraint) => constraint.$?.firstItem !== IMAGE_ID && constraint.$?.secondItem !== IMAGE_ID,
    );
    if (mainView.constraints[0].constraint.length === 0) {
      delete mainView.constraints[0].constraint;
    }
  }

  mainView.color = [
    {
      $: {
        key: "backgroundColor",
        name: "SplashScreenBackground",
      },
    },
  ];

  const dependencies = storyboard.document.dependencies?.[0];
  if (dependencies) {
    dependencies.capability = dependencies.capability ?? [];
    const hasNamedColors = dependencies.capability.some(
      (capability) => capability.$?.name === "Named colors",
    );
    if (!hasNamedColors) {
      dependencies.capability.push({
        $: {
          name: "Named colors",
          minToolsVersion: "9.0",
        },
      });
    }
  }

  storyboard.document.resources = storyboard.document.resources ?? [{}];
  const resources = storyboard.document.resources[0];
  if (resources.image) {
    resources.image = resources.image.filter((image) => !SPLASH_IMAGES.has(image.$?.name));
    if (resources.image.length === 0) {
      delete resources.image;
    }
  }

  const otherNamedColors = (resources.namedColor ?? []).filter(
    (entry) => entry.$?.name !== "SplashScreenBackground",
  );
  resources.namedColor = [
    ...otherNamedColors,
    {
      $: { name: "SplashScreenBackground" },
      color: [
        {
          $: {
            alpha: "1.000",
            blue: rgb.blue,
            green: rgb.green,
            red: rgb.red,
            customColorSpace: "sRGB",
            colorSpace: "custom",
          },
        },
      ],
    },
  ];

  return storyboard;
}

module.exports = function withSeamlessLaunch(config, options = {}) {
  const backgroundColor = options.backgroundColor ?? "#080808";
  return withMod(config, {
    platform: "ios",
    mod: "splashScreenStoryboard",
    action: (next) => {
      next.modResults = withoutSplashLogo(next.modResults, backgroundColor);
      return next;
    },
  });
};
module.exports.withoutSplashLogo = withoutSplashLogo;
