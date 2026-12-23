import { fileDeviceUpdateMessage } from "@opensteer/client/host";
import { SelectableText } from "@opensteer/mobile-selectable-text";
import { useContext, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Image } from "expo-image";
import { TranscriptImageContext, useAssetImage, useTranscriptRun } from "@opensteer/client/react";
import { ImageHold, personalImageSource } from "../images/image-actions.js";
import { color, radius, type } from "../theme.js";
import { ReferenceVisibility, useReferenceNavigation } from "./reference-context.js";
import { Modal } from "../ui/modal.js";

/**
 * An image an agent embedded. Nothing is asked of the Host until it can be
 * seen; until then it holds its place at the shape it will take. A tap opens
 * it in the file viewer.
 */
export function AssetImage({ path, alt = "" }: { path: string; alt?: string }) {
  const owner = useContext(TranscriptImageContext);
  const visible = useContext(ReferenceVisibility);
  const run = useTranscriptRun();
  const preview = useAssetImage(path, "preview", { enabled: visible });
  const navigation = useReferenceNavigation();
  const [open, setOpen] = useState(false);
  if (preview.failed)
    return (
      <Text accessibilityRole="button" onPress={preview.reload} style={styles.fallback}>
        {preview.updateRequired
          ? fileDeviceUpdateMessage
          : (preview.offline ? "Computer offline. " : "") + "Reload " + (alt || "image")}
      </Text>
    );
  if (!owner || !preview.available)
    return (
      <SelectableText selectionColor={color.selectionHighlight} style={styles.fallback}>
        {alt || path}
      </SelectableText>
    );
  const image = preview.image;
  const viewer = navigation?.ports ?? null;
  return (
    <View>
      <ImageHold
        source={personalImageSource(
          owner.client,
          owner.threadId,
          { kind: "path", path, ...run },
          path.split("/").at(-1) || "Image",
        )}
        onPress={() =>
          viewer ? void viewer.openFile({ source: { kind: "path", path, ...run } }) : setOpen(true)
        }
      >
        <Image
          key={preview.retry}
          source={
            image
              ? {
                  uri: image.source,
                  cacheKey: `${preview.deploymentId}:${image.revision}:preview:v1`,
                }
              : null
          }
          cachePolicy="memory-disk"
          contentFit="contain"
          accessibilityLabel={alt}
          style={[
            styles.image,
            {
              aspectRatio: image?.width && image.height ? image.width / image.height : 4 / 3,
            },
          ]}
          onError={preview.onError}
        />
      </ImageHold>
      {open ? <OriginalImage path={path} close={() => setOpen(false)} /> : null}
    </View>
  );
}
function OriginalImage({ path, close }: { path: string; close: () => void }) {
  const owner = useContext(TranscriptImageContext);
  const run = useTranscriptRun();
  const original = useAssetImage(path, "original");
  const image = original.image;
  return (
    <Modal visible onRequestClose={close} animationType="fade">
      <View style={{ flex: 1, backgroundColor: "black", paddingVertical: 60 }}>
        <Pressable accessibilityRole="button" onPress={close}>
          <Text style={{ color: "white", padding: 16 }}>Close</Text>
        </Pressable>
        {original.failed ? (
          <Text style={{ color: "white" }}>
            {original.updateRequired ? fileDeviceUpdateMessage : "Image unavailable"}
          </Text>
        ) : owner ? (
          <ImageHold
            source={personalImageSource(
              owner.client,
              owner.threadId,
              { kind: "path", path, ...run },
              path.split("/").at(-1) || "Image",
            )}
            style={{ flex: 1 }}
          >
            <Image
              key={original.retry}
              source={
                image
                  ? {
                      uri: image.source,
                      cacheKey: `${original.deploymentId}:${image.revision}:original:v1`,
                    }
                  : null
              }
              cachePolicy="memory-disk"
              contentFit="contain"
              style={{ flex: 1 }}
              onError={original.onError}
            />
          </ImageHold>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fallback: { ...type.reading, color: color.text },
  // A bounded place held before the image's own shape is known.
  image: {
    backgroundColor: color.surfaceElevated,
    borderRadius: radius.md,
    maxHeight: 420,
    width: "100%",
  },
});

export function RetainedToolImage({ imageId }: { imageId: string }) {
  const visible = useContext(ReferenceVisibility);
  const preview = useAssetImage({ kind: "transcript-image", imageId }, "preview", {
    enabled: visible,
  });
  const image = preview.image;
  if (preview.failed)
    return (
      <SelectableText selectionColor={color.selectionHighlight} style={styles.fallback}>
        {preview.updateRequired ? fileDeviceUpdateMessage : "Image unavailable"}
      </SelectableText>
    );
  if (!image) return null;
  return (
    <Image
      key={preview.retry}
      accessibilityLabel="Tool image"
      contentFit="contain"
      source={{
        uri: image.source,
        cacheKey: `${preview.deploymentId}:${image.revision}:preview:v62`,
      }}
      style={[
        styles.image,
        { aspectRatio: image.width && image.height ? image.width / image.height : 4 / 3 },
      ]}
      onError={preview.onError}
    />
  );
}
