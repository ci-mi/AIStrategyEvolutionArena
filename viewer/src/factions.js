const definitions = [
  ['电光天蓝', '#38BDF8', '#7DD3FC', 'circle'],
  ['绯红脉冲', '#FF4D6A', '#FF8599', 'diamond'],
  ['荧光青柠', '#A3E635', '#BEF264', 'square'],
  ['霓虹紫罗兰', '#C084FC', '#D8B4FE', 'hexagon'],
  ['熔岩亮橙', '#FB923C', '#FDBA74', 'triangle'],
  ['冰晶薄荷', '#2DD4BF', '#5EEAD4', 'shield'],
];

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map(channel => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const dark = relativeLuminance([9, 14, 22]);
const light = relativeLuminance([248, 250, 252]);
const styles = definitions.map(([name, fill, ink, shape]) => {
  const rgb = fill.slice(1).match(/../g).map(value => parseInt(value, 16));
  const luminance = relativeLuminance(rgb);
  const symbol = (luminance + 0.05) / (dark + 0.05) >= (light + 0.05) / (luminance + 0.05)
    ? '#090E16' : '#F8FAFC';
  return Object.freeze({ name, fill, ink, soft: 'rgba(' + rgb.join(', ') + ', 0.16)', shape, symbol });
});

export function getFactionStyle(index) {
  return styles[index % styles.length];
}

// Normalized outlines shared by map tokens and SVG badges.
const outlines = {
  diamond: [['M', 0, -1], ['L', 1, 0], ['L', 0, 1], ['L', -1, 0]],
  square: [['M', -.66, -.9], ['L', .66, -.9], ['Q', .9, -.9, .9, -.66],
    ['L', .9, .66], ['Q', .9, .9, .66, .9], ['L', -.66, .9],
    ['Q', -.9, .9, -.9, .66], ['L', -.9, -.66], ['Q', -.9, -.9, -.66, -.9]],
  hexagon: [['M', -.5, -.87], ['L', .5, -.87], ['L', 1, 0], ['L', .5, .87],
    ['L', -.5, .87], ['L', -1, 0]],
  triangle: [['M', 0, -1], ['L', 1, .81], ['L', -1, .81]],
  shield: [['M', -.89, -.85], ['L', .89, -.85], ['L', .82, .30],
    ['L', 0, 1], ['L', -.82, .30]],
};

export function drawFactionShape(ctx, shape, x, y, r) {
  if (shape === 'circle') {
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, 2 * Math.PI);
  } else {
    for (const [command, a, b, c, d] of outlines[shape]) {
      if (command === 'M') ctx.moveTo(x + r * a, y + r * b);
      else if (command === 'L') ctx.lineTo(x + r * a, y + r * b);
      else ctx.quadraticCurveTo(x + r * a, y + r * b, x + r * c, y + r * d);
    }
  }
  ctx.closePath();
}

const svgNS = 'http://www.w3.org/2000/svg';
const badgePaths = Object.fromEntries(Object.entries(outlines).map(([shape, commands]) =>
  [shape, commands.map(([command, ...coords]) => command + coords.join(' ')).join(' ') + ' Z']));

export function createFactionBadge(index, size = 12) {
  const { shape, fill, ink } = getFactionStyle(index);
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '-1.15 -1.15 2.3 2.3');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'faction-badge');
  const mark = document.createElementNS(svgNS, shape === 'circle' ? 'circle' : 'path');
  if (shape === 'circle') mark.setAttribute('r', '1');
  else mark.setAttribute('d', badgePaths[shape]);
  mark.setAttribute('fill', fill);
  mark.setAttribute('stroke', ink);
  mark.setAttribute('stroke-width', '0.1');
  mark.setAttribute('stroke-linejoin', 'round');
  svg.append(mark);
  return svg;
}
