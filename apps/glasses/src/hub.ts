import {
  AudioInputSource,
  CreateStartUpPageContainer,
  MenuContainerProperty,
  MenuItemProperty,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk';
import type { CallQueue } from './bridge.js';
import type { HubLike, PageSpec } from './lens.js';

function toContainer(spec: PageSpec) {
  return {
    containerTotalNum: spec.texts.length,
    textObject: spec.texts.map(
      (t) =>
        new TextContainerProperty({
          xPosition: t.x,
          yPosition: t.y,
          width: t.w,
          height: t.h,
          containerID: t.id,
          containerName: t.name,
          zOrderIndex: t.z,
          content: t.content || ' ',
          textColor: t.color,
          isEventCapture: t.capture ? 1 : 0,
          borderWidth: t.border?.width ?? 0,
          borderColor: t.border?.color ?? 0,
          borderRadius: t.border?.radius ?? 0,
        }),
    ),
    menuObject: new MenuContainerProperty({ menuItems: spec.menu.map((m) => new MenuItemProperty(m)) }),
  };
}

/** The lens and microphone over the Even Hub SDK; every call goes through the queue. */
export function sdkHub(bridge: EvenAppBridge, queue: CallQueue): HubLike & { mic(on: boolean): Promise<boolean>; exitDialog(): Promise<void> } {
  return {
    async create(page) {
      const r = await queue.run('createStartUpPageContainer', () => bridge.createStartUpPageContainer(new CreateStartUpPageContainer(toContainer(page))));
      if (r !== StartUpPageCreateResult.success) console.warn('EYELINE: createStartUpPageContainer ->', r);
      return r === StartUpPageCreateResult.success;
    },
    async rebuild(page) {
      return Boolean(await queue.run('rebuildPageContainer', () => bridge.rebuildPageContainer(new RebuildPageContainer(toContainer(page)))));
    },
    async upgrade(id, name, content, color) {
      const r = await queue.run('textContainerUpgrade', () =>
        bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: id, containerName: name, content: content || ' ', ...(color !== undefined ? { textColor: color } : {}) })),
      );
      return Boolean(r);
    },
    async mic(on) {
      return Boolean(await queue.run('audioControl', () => (on ? bridge.audioControl(true, AudioInputSource.Glasses) : bridge.audioControl(false))));
    },
    async exitDialog() {
      await queue.run('shutDownPageContainer', () => bridge.shutDownPageContainer(1));
    },
  };
}
