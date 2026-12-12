import { detectCorners } from "./cover-geometry.js";

self.onmessage = ({ data }) => self.postMessage(detectCorners(data));
