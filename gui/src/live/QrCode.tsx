import { useMemo } from "react";
import { encodeQR, qrPath } from "./qr";

/**
 * Offline QR renderer. The matrix is computed in the renderer; nothing is
 * requested from a QR web service, so a streamer on a locked-down network (or
 * a machine with no internet at all) still gets a scan-able code.
 */
export function QrCode({
  text,
  size = 140,
  label,
}: {
  text: string;
  size?: number;
  label: string;
}) {
  const matrix = useMemo(() => {
    try {
      return encodeQR(text);
    } catch {
      return null;
    }
  }, [text]);

  if (!matrix) {
    return (
      <div className="lan-qr lan-qr-fallback" style={{ width: size, height: size }}>
        {label}
      </div>
    );
  }

  const quiet = 4;
  const span = matrix.size + quiet * 2;
  return (
    <svg
      className="lan-qr"
      width={size}
      height={size}
      viewBox={`0 0 ${span} ${span}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={span} height={span} fill="#ffffff" />
      <g transform={`translate(${quiet} ${quiet})`} fill="#0b0f17">
        <path d={qrPath(matrix)} />
      </g>
    </svg>
  );
}
