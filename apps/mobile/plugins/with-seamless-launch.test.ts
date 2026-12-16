import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";

interface Storyboard {
  document: {
    dependencies?: { capability?: { $: Record<string, string> }[] }[];
    resources?: {
      image?: { $: Record<string, string> }[];
      namedColor?: { $: Record<string, string>; color: { $: Record<string, string> }[] }[];
    }[];
    scenes?: {
      scene?: {
        objects?: {
          viewController?: {
            view?: {
              color?: { $: Record<string, string> }[];
              constraints?: { constraint?: { $: Record<string, string> }[] }[];
              subviews?: { imageView?: { $: Record<string, string> }[] }[];
            }[];
          }[];
        }[];
      }[];
    }[];
  };
}

const { withoutSplashLogo } = createRequire(import.meta.url)("./with-seamless-launch.cjs") as {
  withoutSplashLogo(storyboard: Storyboard, backgroundColor: string): Storyboard;
};

function sampleStoryboard(): Storyboard {
  return {
    document: {
      dependencies: [
        {
          capability: [{ $: { name: "Safe area layout guides", minToolsVersion: "9.0" } }],
        },
      ],
      scenes: [
        {
          scene: [
            {
              objects: [
                {
                  viewController: [
                    {
                      view: [
                        {
                          subviews: [
                            {
                              imageView: [
                                { $: { id: "EXPO-SplashScreen", image: "SplashScreenLogo" } },
                              ],
                            },
                          ],
                          constraints: [
                            {
                              constraint: [
                                {
                                  $: {
                                    firstItem: "EXPO-SplashScreen",
                                    secondItem: "EXPO-ContainerView",
                                  },
                                },
                              ],
                            },
                          ],
                          color: [
                            { $: { key: "backgroundColor", systemColor: "systemBackgroundColor" } },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      resources: [
        {
          image: [{ $: { name: "SplashScreenLogo", width: "160", height: "160" } }],
        },
      ],
    },
  };
}

it("removes the splash logo view, constraints and resource while setting SplashScreenBackground", () => {
  const result = withoutSplashLogo(sampleStoryboard(), "#080808");
  const view =
    result.document.scenes?.[0]?.scene?.[0]?.objects?.[0]?.viewController?.[0]?.view?.[0];
  const resources = result.document.resources?.[0];

  expect(view?.subviews?.[0]?.imageView).toBeUndefined();
  expect(view?.constraints?.[0]?.constraint).toBeUndefined();
  expect(view?.color).toEqual([{ $: { key: "backgroundColor", name: "SplashScreenBackground" } }]);
  expect(resources?.image).toBeUndefined();
  expect(resources?.namedColor).toEqual([
    {
      $: { name: "SplashScreenBackground" },
      color: [
        {
          $: {
            alpha: "1.000",
            blue: (8 / 255).toFixed(16),
            green: (8 / 255).toFixed(16),
            red: (8 / 255).toFixed(16),
            customColorSpace: "sRGB",
            colorSpace: "custom",
          },
        },
      ],
    },
  ]);
  expect(result.document.dependencies?.[0]?.capability).toContainEqual({
    $: { name: "Named colors", minToolsVersion: "9.0" },
  });
});

it("refuses a malformed background color or missing root view", () => {
  expect(() => withoutSplashLogo(sampleStoryboard(), "#080")).toThrow(/backgroundColor/u);
  expect(() => withoutSplashLogo({ document: {} }, "#080808")).toThrow(/root view/u);
});

it("cleans Expo's real SplashScreen.storyboard template after expo-splash-screen removes the image", async () => {
  const require = createRequire(import.meta.url);
  const pluginBuildDir = path.join(
    path.dirname(require.resolve("expo-splash-screen/package.json")),
    "plugin/build",
  );
  const { getTemplateAsync } = require(
    path.join(pluginBuildDir, "withIosSplashScreenStoryboard.js"),
  ) as { getTemplateAsync: () => Promise<Storyboard> };
  const { applySplashScreenStoryboard } = require(
    path.join(pluginBuildDir, "withIosSplashScreenStoryboardImage.js"),
  ) as {
    applySplashScreenStoryboard: (
      storyboard: Storyboard,
      splash: { backgroundColor: string },
    ) => Storyboard;
  };
  const afterExpo = applySplashScreenStoryboard(await getTemplateAsync(), {
    backgroundColor: "#080808",
  });
  const result = withoutSplashLogo(afterExpo, "#080808");
  const view =
    result.document.scenes?.[0]?.scene?.[0]?.objects?.[0]?.viewController?.[0]?.view?.[0];
  const resources = result.document.resources?.[0];

  expect(view?.subviews?.[0]?.imageView).toBeUndefined();
  expect(view?.constraints?.[0]?.constraint).toBeUndefined();
  expect(view?.color).toEqual([{ $: { key: "backgroundColor", name: "SplashScreenBackground" } }]);
  expect(resources?.image).toBeUndefined();
  expect(resources?.namedColor?.[0]?.$.name).toBe("SplashScreenBackground");
  expect(resources?.namedColor?.[0]?.color[0]?.$.red).toBe((8 / 255).toFixed(16));
  expect(result.document.dependencies?.[0]?.capability).toContainEqual({
    $: { name: "Named colors", minToolsVersion: "9.0" },
  });
});
