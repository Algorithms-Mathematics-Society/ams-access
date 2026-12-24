import { useImperativeHandle, useLayoutEffect, useRef, type CSSProperties, type Ref } from "react";
import { returnCameraVideo, takeCameraVideo } from "@/lib/camera-preview";

/** Mirrored, like a mirror on the desk. What is drawn from the video is not. */
const PICTURE: Partial<CSSStyleDeclaration> = {
  display: "block",
  width: "100%",
  height: "100%",
  objectFit: "cover",
  borderRadius: "inherit",
  transform: "scaleX(-1)",
};

/**
 * The candidate's own picture. It fills its parent.
 *
 * React does not own the <video> in it: on Linux the whole page shares one (see
 * `camera-preview.ts`), which moves to the place that was mounted last. So a
 * screen shows the camera in one place. `ref` is that <video>, for
 * `startCameraPreview`.
 */
export function CameraVideo({
  ref,
  label,
  style,
}: {
  ref: Ref<HTMLVideoElement>;
  label?: string;
  style?: CSSProperties;
}) {
  const placeRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Before the browser can notice that the video left its former place: moved
  // within one step, it does not even pause.
  useLayoutEffect(() => {
    const video = takeCameraVideo();
    videoRef.current = video;
    Object.assign(video.style, PICTURE);
    placeRef.current?.replaceChildren(video);
    return () => {
      videoRef.current = null;
      returnCameraVideo(video);
    };
  }, []);

  useLayoutEffect(() => {
    if (label) videoRef.current?.setAttribute("aria-label", label);
    else videoRef.current?.removeAttribute("aria-label");
  }, [label]);

  useImperativeHandle(ref, () => videoRef.current as HTMLVideoElement, []);

  return <div ref={placeRef} style={{ width: "100%", height: "100%", ...style }} />;
}
