import {
  AudioInputSource,
  CreateStartUpPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk';

/**
 * The lens: two text containers on the 576 x 288 canvas.
 *   1. status  (top line, dim)   e.g. "EYELINE  LIVE  02:14"
 *   2. card    (5 lines, bright) the one cue that matters now; captures input
 * Everything is mirrored into the phone-side preview so the simulator, a
 * browser and the phone all show the same thing.
 */
export interface Lens {
  status(text: string): Promise<void>;
  card(text: string): Promise<void>;
  mic(on: boolean): Promise<boolean>;
  readonly native: boolean;
}

const STATUS = { id: 1, name: 'status' };
const CARD = { id: 2, name: 'card' };

export async function createLens(bridge: EvenAppBridge | null, preview: (status: string, card: string) => void): Promise<Lens> {
  let statusText = 'EYELINE';
  let cardText = '';
  const mirror = () => preview(statusText, cardText);

  if (!bridge) {
    mirror();
    return {
      native: false,
      async status(t) {
        statusText = t;
        mirror();
      },
      async card(t) {
        cardText = t;
        mirror();
      },
      async mic() {
        return false;
      },
    };
  }

  const result = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 2,
    textObject: [
      new TextContainerProperty({
        xPosition: 8,
        yPosition: 4,
        width: 560,
        height: 36,
        containerID: STATUS.id,
        containerName: STATUS.name,
        zOrderIndex: 1,
        content: statusText,
        textColor: 2,
        isEventCapture: 0,
      }),
      new TextContainerProperty({
        xPosition: 8,
        yPosition: 44,
        width: 560,
        height: 240,
        containerID: CARD.id,
        containerName: CARD.name,
        zOrderIndex: 2,
        content: ' ',
        textColor: 4,
        isEventCapture: 1,
      }),
    ],
  }));
  if (result !== StartUpPageCreateResult.success) {
    console.warn('EYELINE: createStartUpPageContainer failed', result);
  }

  // Serialise updates: the firmware prefers one in-flight update at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (fn: () => Promise<unknown>) => (chain = chain.then(fn).catch(() => undefined));

  return {
    native: true,
    status(t) {
      statusText = t;
      mirror();
      return enqueue(() => bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: STATUS.id, containerName: STATUS.name, content: t || ' ' }))) as Promise<void>;
    },
    card(t) {
      cardText = t;
      mirror();
      return enqueue(() => bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: CARD.id, containerName: CARD.name, content: t || ' ' }))) as Promise<void>;
    },
    async mic(on) {
      try {
        return await bridge.audioControl(on, AudioInputSource.Glasses);
      } catch {
        return false;
      }
    },
  };
}
