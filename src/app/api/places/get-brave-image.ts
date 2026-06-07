import { redis } from "@/server/cache";
import { supabase } from "@/server/supabase";
import { ApiResponse, BraveImageResponse, ImageReturn } from "@/server/types";
import crypto from "node:crypto";
import sharp from "sharp";

if (!process.env.BRAVE_SECRET) {
  throw new Error("Brave API Key is not set");
}
const nameURL = new URLSearchParams([
  ["safeSearch", "strict"],
  ["count", "1"],
]);

export default async function getBraveImage(
  urlQuery: string,
  minSize: [number, number] = [144, 176],
): Promise<ApiResponse<ImageReturn>> {
  const redisData = await redis.get<{
    data: { image: string; thumbnail: string };
    status: "success";
  }>(urlQuery);

  if (redisData) return redisData;

  const data = await fetch(
    `https://api.search.brave.com/res/v1/images/search?${nameURL.toString()}&${urlQuery}`,
    {
      method: "GET",
      headers: {
        "X-Subscription-Token": process.env.BRAVE_SECRET!,
        Accept: "application/json",
      },
    },
  )
    .then((response) => response.json())
    .then((data) => data as BraveImageResponse);

  if ("error" in data)
    return {
      message: data.error.code ?? "Something went wrong",
      status: "error",
    };
  if (!data.results.length) {
    console.error(urlQuery);
    console.error(JSON.stringify(data));
  }
  if (data.results.length === 0 || !data.results[0].properties?.url)
    // TODO return a better empty value, although this is unlikely to happen
    return {
      data: {
        image: "",
        thumbnail: "",
      },
      status: "success",
    };

  const item = data.results[0];
  try {
    const imageBuffer = await fetch(item.properties!.url!).then((res) =>
      res.arrayBuffer(),
    );
    const resized = await sharp(imageBuffer)
      .resize(
        (item.properties?.width ?? 0) /
          (item.properties?.height ?? Number.EPSILON) <
          minSize[0] / minSize[1] // Max size of displayed image. Make sure image is at least enough to cover
          ? { width: minSize[0] + 24 }
          : { height: minSize[1] + 24 },
      )
      .toFormat("jpeg")
      .toBuffer();
    const fileName = `${crypto.hash("sha256", urlQuery)}.jpeg`;
    const { data: storageData, error } = await supabase.storage
      .from("place-thumbnails")
      .upload(fileName, resized, {
        contentType: "image/jpeg",
        upsert: true,
      });

    if (error || !storageData) {
      console.error(error.message);
      return { message: error.message, status: "error" };
    }

    const { data: path } = supabase.storage
      .from("place-thumbnails")
      .getPublicUrl(fileName);

    const result: ApiResponse<ImageReturn> = {
      data: {
        image: item.properties?.url ?? "",
        thumbnail: path.publicUrl,
      },
      status: "success",
    };

    await redis.set(urlQuery, result, { ex: 2629746 }); //6 months

    return result;
  } catch (e) {
    console.error(e);
    // Fallback to google provided thumbnail if resizing fails
    return {
      status: "success",
      data: {
        image: item.properties?.url ?? "",
        thumbnail: item.thumbnail?.src ?? "",
      },
    };
  }
}
