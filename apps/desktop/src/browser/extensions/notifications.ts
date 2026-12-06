import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import { Notification, nativeImage, type NativeImage } from "electron";
import type { ExtensionRouter } from "./extension-router.js";
import { isRecord, requireExtensionPermission, resolveExtensionFile } from "./permissions.js";

const MAX_NOTIFICATIONS_PER_EXTENSION = 64;
const MAX_ICON_DATA_URL_LEN = 256 * 1_024;
const MAX_ICON_FILE_SIZE = 1_024 * 1_024;
const MAX_ICON_DIMENSION = 2_048;

interface NotificationContent {
  readonly title: string;
  readonly message: string;
  readonly silent: boolean;
  readonly icon: NativeImage | undefined;
  readonly buttons: readonly string[];
}

interface ActiveNotification {
  readonly content: NotificationContent;
  readonly close: () => void;
}

function parseIcon(iconUrl: unknown, extensionPath: string): NotificationContent["icon"] {
  if (typeof iconUrl !== "string" || !iconUrl) return undefined;
  let image: NativeImage;
  if (iconUrl.startsWith("data:image/")) {
    if (iconUrl.length > MAX_ICON_DATA_URL_LEN) {
      throw new Error("Notification icon exceeds size limit.");
    }
    image = nativeImage.createFromDataURL(iconUrl);
  } else {
    image = nativeImage.createFromBuffer(readIconFile(extensionPath, iconUrl));
  }
  if (image.isEmpty()) return undefined;
  const { width, height } = image.getSize();
  if (width > MAX_ICON_DIMENSION || height > MAX_ICON_DIMENSION) {
    throw new Error("Notification icon exceeds dimension limit.");
  }
  return image;
}

function readIconFile(extensionPath: string, iconUrl: string): Buffer {
  const candidate = resolveExtensionFile(extensionPath, iconUrl);
  if (!candidate) throw new Error("Invalid notification iconUrl.");
  let fd: number;
  try {
    const root = realpathSync(extensionPath);
    const file = realpathSync(candidate);
    const relative = path.relative(root, file);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error("Icon must be inside the extension directory.");
    }
    fd = openSync(file, constants.O_RDONLY | noFollowFlag() | constants.O_NONBLOCK);
  } catch {
    throw new Error("Invalid notification iconUrl.");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Invalid notification iconUrl.");
    if (stat.size > MAX_ICON_FILE_SIZE) throw new Error("Notification icon exceeds size limit.");
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) return buffer.subarray(0, length);
      length += count;
    }
    throw new Error("Notification icon changed while being read.");
  } finally {
    closeSync(fd);
  }
}

function parseButtons(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Notification buttons must be an array.");
  return Array.from(value.slice(0, 2), (button) => {
    if (!isRecord(button) || typeof button.title !== "string" || !button.title.trim()) {
      throw new Error("Notification buttons require a non-empty title.");
    }
    return button.title.trim().slice(0, 256);
  });
}

export class ExtensionNotifications {
  readonly #active = new Map<string, Map<string, ActiveNotification>>();

  readonly #router: ExtensionRouter;

  constructor(router: ExtensionRouter) {
    this.#router = router;
    router.handle("notifications.create", ({ extension }, arg1, arg2) => {
      requireExtensionPermission(extension, "notifications");
      const id = typeof arg1 === "string" && arg1 ? arg1.slice(0, 128) : randomUUID();
      const options = isRecord(arg1) ? arg1 : arg2;
      if (
        !isRecord(options) ||
        typeof options.title !== "string" ||
        typeof options.message !== "string"
      ) {
        throw new Error("notifications.create requires title and message.");
      }
      const active = this.#active.get(extension.id);
      if (active && !active.has(id) && active.size >= MAX_NOTIFICATIONS_PER_EXTENSION) {
        throw new Error("Extension exceeded maximum active notifications.");
      }
      this.#show(extension.id, id, {
        title: options.title.slice(0, 256),
        message: options.message.slice(0, 1_024),
        silent: options.silent === true,
        icon: parseIcon(options.iconUrl, extension.path),
        buttons: parseButtons(options.buttons),
      });
      return id;
    });
    router.handle("notifications.update", ({ extension }, id, options) => {
      requireExtensionPermission(extension, "notifications");
      if (typeof id !== "string" || !isRecord(options)) return false;
      const previous = this.#active.get(extension.id)?.get(id)?.content;
      if (!previous) return false;
      this.#show(extension.id, id, {
        title: typeof options.title === "string" ? options.title.slice(0, 256) : previous.title,
        message:
          typeof options.message === "string" ? options.message.slice(0, 1_024) : previous.message,
        silent: typeof options.silent === "boolean" ? options.silent : previous.silent,
        icon: parseIcon(options.iconUrl, extension.path) ?? previous.icon,
        buttons: options.buttons === undefined ? previous.buttons : parseButtons(options.buttons),
      });
      return true;
    });
    router.handle("notifications.clear", ({ extension }, id) => {
      requireExtensionPermission(extension, "notifications");
      if (typeof id !== "string") return false;
      const notification = this.#active.get(extension.id)?.get(id);
      notification?.close();
      return Boolean(notification);
    });
    router.handle("notifications.getAll", ({ extension }) => {
      requireExtensionPermission(extension, "notifications");
      return Object.fromEntries(
        Array.from(this.#active.get(extension.id)?.keys() ?? [], (id) => [id, true]),
      );
    });
    router.handle("notifications.getPermissionLevel", ({ extension }) => {
      requireExtensionPermission(extension, "notifications");
      return Notification.isSupported() ? "granted" : "denied";
    });
  }

  removeExtension(extensionId: string): void {
    const active = this.#active.get(extensionId);
    if (!active) return;
    for (const notification of active.values()) notification.close();
  }

  dispose(): void {
    for (const extensionId of this.#active.keys()) this.removeExtension(extensionId);
  }

  #show(extensionId: string, id: string, content: NotificationContent): void {
    const notification = new Notification({
      title: content.title,
      body: content.message,
      silent: content.silent,
      ...(content.icon ? { icon: content.icon } : {}),
      actions: content.buttons.map((text) => ({ type: "button", text })),
    });
    this.#active.get(extensionId)?.get(id)?.close();
    const active = this.#active.get(extensionId) ?? new Map<string, ActiveNotification>();
    this.#active.set(extensionId, active);

    const onClick = () => this.#router.sendToExtension(extensionId, "notifications.onClicked", id);
    const onAction = (
      details: Electron.Event<Electron.NotificationActionEventParams>,
      index: number,
    ) => {
      const buttonIndex = details.actionIndex ?? index;
      if (
        !Number.isInteger(buttonIndex) ||
        buttonIndex < 0 ||
        buttonIndex >= content.buttons.length
      )
        return;
      this.#router.sendToExtension(extensionId, "notifications.onButtonClicked", id, buttonIndex);
    };
    const onClose = () => {
      detach();
      this.#router.sendToExtension(extensionId, "notifications.onClosed", id, true);
    };
    const detach = () => {
      notification.off("click", onClick);
      notification.off("action", onAction);
      notification.off("close", onClose);
      active.delete(id);
      if (!active.size) this.#active.delete(extensionId);
    };
    active.set(id, {
      content,
      close: () => {
        detach();
        notification.close();
      },
    });
    notification.on("click", onClick);
    notification.on("action", onAction);
    notification.once("close", onClose);
    try {
      notification.show();
    } catch (error) {
      detach();
      throw error;
    }
  }
}
