"use client";

import { useState } from "react";
import Image from "next/image";
import { resolveCourseImageUrl, getLocalFallbackImage, isVectorImage } from "@/lib/courseImage";

interface CourseImageProps {
  src: string | null | undefined;
  alt: string;
  className?: string;
  loading?: "lazy" | "eager";
  /** Above-the-fold cover: high fetch priority, never lazy. */
  priority?: boolean;
  sizes?: string;
}

export function CourseImage({
  src,
  alt,
  className = "",
  loading = "lazy",
  priority = false,
  sizes = "(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw",
}: CourseImageProps) {
  const [failed, setFailed] = useState(false);

  const cdnUrl = resolveCourseImageUrl(src);
  const fallbackUrl = getLocalFallbackImage();

  if (!cdnUrl && !fallbackUrl) return null;

  const finalSrc = failed ? (fallbackUrl ?? null) : (cdnUrl ?? null);
  if (!finalSrc) return null;

  return (
    <Image
      src={finalSrc}
      alt={alt}
      fill
      className={className}
      sizes={sizes}
      priority={priority}
      loading={priority ? "eager" : loading}
      unoptimized={isVectorImage(finalSrc)}
      onError={() => setFailed(true)}
    />
  );
}
