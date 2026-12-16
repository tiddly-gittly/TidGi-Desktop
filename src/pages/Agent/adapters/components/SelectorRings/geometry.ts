const halfSweep = 48 * Math.PI / 180;
const labelMargin = 8;
const closeButtonWidth = 32;

/** Keep the vertical span shared so the model column retains all visible stops. */
export function pickerGeometry(count: number, viewportWidth: number, viewportHeight: number) {
  const available = viewportWidth - 34;
  const maxHalfChord = Math.max(80, Math.min(340, (viewportHeight - 148) / 2 - 26));
  // The arc bows left by the sagitta. Reserve that space only once, not once per column.
  const maxBow = Math.max(38, Math.min(available * 0.22, available - count * 52 - labelMargin - closeButtonWidth));
  const halfChord = Math.min(maxHalfChord, maxBow / Math.tan(halfSweep / 2));
  const bow = halfChord * Math.tan(halfSweep / 2);
  const left = Math.ceil(bow) + labelMargin;
  const right = Math.min(left, Math.max(closeButtonWidth, Math.floor(available / 6) - 32));
  const pitch = Math.max(52, Math.min(192, Math.floor((available - left - right) / count)));
  const firstX = left + pitch / 2;
  const lastX = firstX + (count - 1) * pitch;
  const width = left + pitch * count + right;
  const centerY = Math.ceil(halfChord) + 26;
  const slots = Math.max(1, Math.floor(halfChord / 50));
  const fieldPitch = (width - 2 * closeButtonWidth) / count;
  const bowStep = count > 1 ? Math.min(bow * 0.32 / (count - 1), pitch * 0.15) : 0;
  return { pitch, fieldPitch, firstX, lastX, centerY, width, height: 2 * centerY, halfChord, bow, bowStep, count, slots };
}

export type PickerGeometry = ReturnType<typeof pickerGeometry>;

export function arcGeometry(layout: PickerGeometry, column: number) {
  const { pitch, firstX, centerY, halfChord, slots, bowStep } = layout;
  const bow = layout.bow - (layout.count - 1 - column) * bowStep;
  const angle = 2 * Math.atan(bow / halfChord);
  const radius = halfChord / Math.sin(angle);
  const centerX = firstX + pitch * column - radius;
  const point = (radians: number) => ({
    x: centerX + radius * Math.cos(radians),
    y: centerY + radius * Math.sin(radians),
  });
  const start = point(-angle);
  const end = point(angle);
  const path = `M${start.x} ${start.y} A${radius} ${radius} 0 0 1 ${end.x} ${end.y}`;
  // A thick stroke grows sideways at the tips and steals neighboring wheel gestures.
  // Instead, translate both boundaries by the same x offset at every height.
  const halfWidth = (pitch - bowStep) / 2 - 2;
  const hitArea = `M${start.x - halfWidth} ${start.y} A${radius} ${radius} 0 0 1 ${end.x - halfWidth} ${end.y}
    h${halfWidth * 2} A${radius} ${radius} 0 0 0 ${start.x + halfWidth} ${start.y} Z`;
  const stride = angle / slots;
  const fieldWidth = pitch < 128 ? layout.fieldPitch : pitch;
  const fieldLeft = pitch < 128 ? closeButtonWidth + column * fieldWidth : firstX + column * pitch - pitch / 2;
  return { angle, radius, centerX, path, hitArea, halfWidth, fieldLeft, fieldWidth, point, slots, stride };
}
