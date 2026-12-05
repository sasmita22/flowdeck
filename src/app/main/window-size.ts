type Rect = { x: number; y: number; width: number; height: number };

type Size = { width: number; height: number };

const share = 0.8;
const minimum: Size = { width: 960, height: 640 };
const testSizeSwitch = "--flowdeck-test-window-size=";

const centred = (workArea: Rect, { width, height }: Size): Rect => ({
  x: workArea.x + Math.round((workArea.width - width) / 2),
  y: workArea.y + Math.round((workArea.height - height) / 2),
  width,
  height,
});

export const minimumWindowSize = (workArea: Rect): Size => ({
  width: Math.min(minimum.width, workArea.width),
  height: Math.min(minimum.height, workArea.height),
});

export const defaultWindowBounds = (workArea: Rect): Rect => {
  const floor = minimumWindowSize(workArea);
  return centred(workArea, {
    width: Math.max(Math.round(workArea.width * share), floor.width),
    height: Math.max(Math.round(workArea.height * share), floor.height),
  });
};

export const testWindowBounds = (args: readonly string[], workArea: Rect): Rect | undefined => {
  const value = args.find((arg) => arg.startsWith(testSizeSwitch))?.slice(testSizeSwitch.length);
  const size = /^([1-9]\d*)x([1-9]\d*)$/.exec(value ?? "");
  return size === null
    ? undefined
    : centred(workArea, { width: Number(size[1]), height: Number(size[2]) });
};
