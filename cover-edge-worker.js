import { detectCorners } from "./cover-geometry.js?v=17.1";

self.onmessage = ({ data }) => self.postMessage(detectCorners(data));
