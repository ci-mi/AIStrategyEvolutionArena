// Coordinates and offsets are CSS pixels relative to the canvas.
export const MIN_SCALE = 1, MAX_SCALE = 6;
export const home = () => ({scale: 1, panX: 0, panY: 0});
const within = (value, low, high) => Math.max(low, Math.min(high, value));

export function clamp(camera, viewport, baseBoard) {
    const scale = within(camera.scale, MIN_SCALE, MAX_SCALE);
    if (scale === 1) return home();
    // Even at an extreme pan, at least half the shorter span remains visible.
    function offset(pan, start, size, origin, extent) {
        const length = extent * scale;
        const margin = Math.min(size, length) / 2;
        return within(pan, start + margin - origin - length, start + size - margin - origin);
    }
    return {scale,
        panX: offset(camera.panX, viewport.x, viewport.width, baseBoard.x, baseBoard.width),
        panY: offset(camera.panY, viewport.y, viewport.height, baseBoard.y, baseBoard.height)};
}

export function zoomAt(camera, nextScale, x, y, viewport, baseBoard) {
    const scale = within(nextScale, MIN_SCALE, MAX_SCALE);
    const ratio = scale / camera.scale;
    return clamp({scale,
        panX: camera.panX + (x - baseBoard.x - camera.panX) * (1 - ratio),
        panY: camera.panY + (y - baseBoard.y - camera.panY) * (1 - ratio)
    }, viewport, baseBoard);
}

export function focusCell(camera, col, row, viewport, baseBoard) {
    if (camera.scale === 1) return home();
    const cell = baseBoard.cell * camera.scale;
    const x = baseBoard.x + camera.panX + (col + .5) * cell;
    const y = baseBoard.y + camera.panY + (row + .5) * cell;
    const cx = viewport.x + viewport.width / 2, cy = viewport.y + viewport.height / 2;
    if (Math.abs(x - cx) <= viewport.width * .4 && Math.abs(y - cy) <= viewport.height * .4) return camera;
    return clamp({scale: camera.scale, panX: camera.panX + cx - x, panY: camera.panY + cy - y}, viewport, baseBoard);
}
