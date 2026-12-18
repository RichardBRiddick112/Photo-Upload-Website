# Event photo sharing site

A ready-to-deploy photo and video sharing site for weddings, birthdays, reunions, parties, or any event. Guests open one link, take or upload photos and videos, and everyone sees them in a shared gallery.

**Using this for a new event?** Click **Use this template** at the top of this GitHub page (or fork it), then follow [Set up for your event](#set-up-for-your-event) and [Deploy](#deploy-about-10-minutes). Each event gets its own copy, its own Cloudflare Worker, and its own photo bucket, so galleries never mix.

Right on the home page, guests can **take photos** or **record videos** with the site's built-in camera, which stays open so they can take as many shots as they like before tapping **Done**, or **choose photos and videos from their library**, then upload the whole batch at once. (If a browser blocks the camera, guests can fall back to their phone's camera app, one shot at a time.) Everything shows up in a shared gallery for everyone. New photos appear on everyone's screen automatically within about 20 seconds. Tapping a photo opens it full size with a download link.

It runs entirely on Cloudflare's free tier:
- **Cloudflare Workers** serves the site and handles uploads (`src/index.js`)
- **Cloudflare R2** stores the photos (10 GB free, no download fees)

## Set up for your event

Everything event-specific lives in `wrangler.jsonc`:

| Setting | What it does | Example |
|---|---|---|
| `name` | The Worker's name, and part of its address (`https://<name>.<you>.workers.dev`). Use a new one per event. | `"smith-reunion-2027"` |
| `r2_buckets[0].bucket_name` | The R2 bucket that holds this event's photos. Use a new one per event and create it before deploying. | `"smith-reunion-2027"` |
| `SITE_TITLE` | Big heading, browser tab title, and "Download all" zip name. | `"Smith Family Reunion"` |
| `SITE_TAGLINE` | Small line above the heading. | `"Share the love"` |
| `SITE_SUBTITLE` | Line under the heading. | `"Add your photos from the weekend!"` |
| `SITE_ICON` | Emoji used as the browser tab icon. | `"💍"`, `"🎂"`, `"🎓"` |
| `MAX_VIDEO_SECONDS` | Longest video guests can record with **Record video**. Library uploads have no limit. | `"120"` |
| `TIME_ZONE` | Your event's time zone, used for file times in the zip. | `"America/Chicago"` |

**Background and colors:** the page has a plain dark background. To use a photo, add it as `public/bg.jpg` and follow the comment above `body::before` in `public/style.css`. Colors and fonts are in the same file.

**Admin password:** set a separate `ADMIN_PASSWORD` secret for each event (see [Deleting photos and videos](#deleting-photos-and-videos)). Never put it in `wrangler.jsonc`.

**Reusing one copy for several events?** You can, but change `name` and `bucket_name` each time, or the new event will share the old event's gallery.

## Deploy (about 10 minutes)

You need [Node.js](https://nodejs.org) 18+ and a free Cloudflare account.

1. **Turn on R2.** In the Cloudflare dashboard, open **R2 Object Storage** and enable it. (It asks for a card even on the free plan, but 10 GB of storage is free.)

2. **Install and log in.** In this folder, run:
   ```
   npm install
   npx wrangler login
   ```

3. **Create the photo bucket:**
   ```
   npx wrangler r2 bucket create event-photos
   ```

4. **Set up your event** in `wrangler.jsonc` (see [Set up for your event](#set-up-for-your-event)).

5. **Deploy:**
   ```
   npm run deploy
   ```
   Wrangler prints your site's address, like `https://event-photos.<you>.workers.dev`. Share that link (or a QR code of it on the tables).

### Or deploy straight from GitHub (no command line)
1. Turn on R2 and create a bucket named `event-photos` in the dashboard (**R2 Object Storage → Create bucket**).
2. Go to **Workers & Pages → Create → Import a repository**, pick this repo, and keep the default deploy command (`npx wrangler deploy`).
3. Every push to `main` redeploys the site automatically.

### Optional: your own domain
In the Cloudflare dashboard, open **Workers & Pages → event-photos → Settings → Domains & Routes → Add → Custom domain**, and enter something like `photos.yourdomain.com` (the domain must be on Cloudflare).

## Try it on your computer first
```
npm install
npm run dev
```
Then open http://localhost:8787. Local uploads are stored in `.wrangler/` and never touch your real bucket.

## Saving and downloading

- **Save to phone:** photos and videos taken with the site's camera are also saved to the guest's phone when they tap **Done** (they can untick "Also save to my phone"). Websites can't write to the photo library directly, so on iPhone/iPad the share sheet opens and the guest taps **Save Images**; on Android the files are downloaded and show up in Gallery / Google Photos under **Download**.
- **One photo:** open it and tap **Download**.
- **Everything:** **Download all** (above the gallery) downloads one .zip of every photo and video at full quality, numbered in the order they were taken and named after whoever shared them. File times in the zip use `TIME_ZONE` from `wrangler.jsonc`. The zip is built on the fly, so it works however big the gallery gets (this uses the Workers Paid plan's longer CPU limit, set in `wrangler.jsonc`).

## Deleting photos and videos

- **Guests** can delete their own uploads: they open the photo or video on the same phone they uploaded from and tap **Delete** (twice, to confirm).
- **You (admin)** can delete anything. First set an admin password as a secret in Cloudflare: **Workers & Pages → event-photos → Settings → Variables and Secrets → Add**, choose type **Secret**, name it `ADMIN_PASSWORD`, and enter your password. (Or run `npx wrangler secret put ADMIN_PASSWORD`.) Then on the site, tap **Admin** at the bottom of the page, sign in, and a **Delete** button appears on every photo and video. Your phone stays signed in until you tap **Sign out**.
- Deleted files are removed from R2 for good.

## Managing photos

- **Download everything after the event:** in the R2 bucket page you can download files, or use any S3 tool (e.g. `rclone`) with an R2 API token to copy the whole `photos/` folder at once.

## Notes
- **Sorted by when it was taken:** the gallery is ordered by each photo's or video's capture time, read on the guest's phone from the photo's EXIF data or the video's metadata, so it tells the story of the day no matter when people upload. Guests can switch between oldest first and newest first. Files with no capture time (for example, screenshots or photos sent through messaging apps, which strip it) use the file's date, or the upload time.
- Full-quality originals are kept; the gallery shows small preview images made on the guest's phone, so it stays fast.
- **Videos:** ones recorded with the site's camera stop automatically at 2 minutes (change `MAX_VIDEO_SECONDS`). Videos picked from the library have no length limit.
- The built-in camera takes photos at the resolution the browser gives it (usually up to 4K), without the phone camera app's extras like portrait mode or night mode. For those, guests can take photos in their camera app and use **Upload from library**.
- Large files (anything over 20 MB, so most videos) upload in 10 MB chunks, with automatic retries, up to 4 GB per file. Guests should keep the page open until their upload finishes.
- Videos use R2 storage quickly (a minute of 4K phone video is roughly 400 MB). Keep an eye on the 10 GB free allowance; beyond it, R2 costs about $0.015 per GB per month.
- iPhones normally convert photos to JPEG when uploading through a browser. If a guest's browser sends a raw HEIC file, it's still saved, but some non-Apple browsers can't display HEIC.
- Anyone with the link can see the gallery and upload to it, so share the link only with your guests.
