import type { CameraView } from "expo-camera";
import {
  ImageManipulator,
  SaveFormat,
  type ImageManipulatorContext,
  type ImageRef,
} from "expo-image-manipulator";
import { Dimensions, Platform } from "react-native";

const quality = 0.9;

/** A temporary JPEG of the photo at `uri`, upright and at its own size. */
export function photoAsJpeg(uri: string): Promise<string> {
  return save(ImageManipulator.manipulate(uri));
}

/** Takes the photo the preview shows, `ratio` wide for each point of its height: a temporary JPEG. */
export async function takePhoto(camera: CameraView, ratio: number): Promise<string> {
  // iOS crops a photo to its preview. Android's preview fills its frame but the photo is
  // everything the sensor saw, turned as the phone is held even while the screen is not.
  if (Platform.OS !== "android") return (await camera.takePictureAsync({ quality })).uri;
  const screen = Dimensions.get("screen");
  const photo = await camera.takePictureAsync({ pictureRef: true });
  try {
    const turned = photo.width > photo.height !== screen.width > screen.height;
    const edit = ImageManipulator.manipulate(photo);
    edit.crop(centredCrop(photo, turned ? 1 / ratio : ratio));
    return await save(edit);
  } finally {
    photo.release();
  }
}

/** The largest part of `photo` as wide as `ratio` says, from its middle. */
export function centredCrop(
  photo: { readonly height: number; readonly width: number },
  ratio: number,
): { height: number; originX: number; originY: number; width: number } {
  const width = Math.min(photo.width, Math.round(photo.height * ratio));
  const height = Math.min(photo.height, Math.round(photo.width / ratio));
  return {
    height,
    originX: Math.floor((photo.width - width) / 2),
    originY: Math.floor((photo.height - height) / 2),
    width,
  };
}

async function save(edit: ImageManipulatorContext): Promise<string> {
  let image: ImageRef | undefined;
  try {
    image = await edit.renderAsync();
    return (await image.saveAsync({ compress: quality, format: SaveFormat.JPEG })).uri;
  } finally {
    image?.release();
    edit.release();
  }
}
