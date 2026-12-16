const minimumHalfSweep = 43 * Math.PI / 180;
const maximumHalfSweep = 56 * Math.PI / 180;

/** The header is separate from the drawing surface. Every track shares a single pole and sweep. */
export function pickerGeometry(count: number, viewportWidth: number, viewportHeight: number) {
  const halfHeight = Math.max(100, Math.min(375, (viewportHeight - 148) / 2));
  const maxPitch = (halfHeight - 20) / Math.sin(minimumHalfSweep) / (count - 0.4);
  const pitch = Math.floor(Math.max(56, Math.min(180, (viewportWidth - 34) / (count + 1), maxPitch)));
  const outerRadius = (count - 0.4) * pitch;
  const angle = Math.asin(Math.min(Math.sin(maximumHalfSweep), (halfHeight - 20) / outerRadius));
  const centerY = Math.ceil(outerRadius * Math.sin(angle)) + 20;
  const centerX = pitch * 0.4;
  const edge = pitch;
  const width = (count - 1) * pitch + edge * 2;
  return { pitch, centerX, centerY, width, height: 2 * centerY, angle, edge };
}

export type PickerGeometry = ReturnType<typeof pickerGeometry>;

export function arcGeometry(layout: PickerGeometry, column: number) {
  const { pitch, centerX, centerY, angle } = layout;
  const radius = pitch * (column + 0.6);
  const point = (radians: number) => ({
    x: centerX + radius * Math.cos(radians),
    y: centerY + radius * Math.sin(radians),
  });
  const start = point(-angle);
  const end = point(angle);
  const path = `M${start.x} ${start.y} A${radius} ${radius} 0 0 1 ${end.x} ${end.y}`;
  const slots = Math.max(1, Math.floor(radius * Math.sin(angle) / 48));
  const stride = angle / slots;
  return { radius, path, point, slots, stride };
}
