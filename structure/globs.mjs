import { minimatch } from 'minimatch';

export const matches = (file, patterns) => patterns.some(pattern => minimatch(file, pattern, { dot: true, nonegate: true, nocomment: true }));
