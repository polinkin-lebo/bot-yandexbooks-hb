"""Build private invitation stickers from Staff originals and Figma balloon layers.

Requires Pillow. All employee data and artwork inputs stay in private/.
"""
import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps

# Exact layer order and relative geometry from Figma groups 3935:1466–1468.
TEMPLATES = [
    ((577, 491), [("big", 0, 0, 269, 404), ("portrait", 154, 43, 318, 318), ("small", 366, 174, 211, 317), ("dot", 464, 83, 29, 29)]),
    ((581, 458), [("big", 312, 0, 269, 404), ("portrait", 106, 50, 318, 318), ("small", 0, 141, 211, 317), ("dot", 77, 104, 29, 29)]),
    ((544, 431), [("small", 0, 114, 211, 317), ("portrait", 106, 50, 318, 318), ("big", 332, 0, 212, 318), ("dot", 467, 223, 29, 29)]),
]
CHAT_TEMPLATES = [
    [("big", -62, 14, 269, 404), ("portrait", 100, 100, 318, 318), ("small", 318, 194, 227, 341), ("dot", 378, 86, 42, 42)],
    [("big", 314, 14, 269, 404), ("portrait", 100, 100, 318, 318), ("dot", 58, 139, 42, 42), ("small", 0, 216, 211, 317)],
    [("small", -11, 114, 211, 317), ("portrait", 100, 100, 318, 318), ("big", 311, 14, 269, 404), ("dot", 100, 383, 35, 35)],
]


def portrait(original, faces):
    image = ImageOps.exif_transpose(Image.open(original)).convert("RGB")
    width, height = image.size
    face = max(faces, key=lambda f: f["width"] * f["height"])
    cx = (face["x"] + face["width"] / 2) * width
    cy = (face["y"] + face["height"] / 2) * height
    side = min(max(face["width"] * width, face["height"] * height) * 2.4,
               2 * cx, 2 * (width - cx), 2 * cy, 2 * (height - cy))
    result = image.crop((cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2))
    return result


def build(root, members, faces, output, chat=False):
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    layers = {name: Image.open(root / "templates" / f"{name}.png").convert("RGBA")
              for name in ("big", "small", "dot")}
    if chat:
        layers = {"big": Image.open(root / "templates" / "balloon-original.png").convert("RGBA"),
                  **{name: Image.open(root / "templates" / f"chat-{name}-2x.png").convert("RGBA") for name in ("small", "dot")}}
    # Known birthdays alternate 1→2→3 chronologically, identically for every recipient.
    members = sorted(members, key=lambda m: (m.get("birthday") or "99-99", m["login"]))
    manifest = []
    for index, member in enumerate(members):
        variant = index % len(TEMPLATES)
        (width, height), layout = TEMPLATES[variant]
        if chat:
            width, height, layout = 517, 517, CHAT_TEMPLATES[variant]
        photo = portrait(root / "originals" / f'{member["login"]}.jpg', faces[member["login"]])
        scale = 1000 / 517 if chat else .82
        composition = Image.new("RGBA", (round(width * scale), round(height * scale)))
        for name, x, y, w, h in layout:
            size = (round(w * scale), round(h * scale))
            source = photo if name == "portrait" else layers[name]
            layer = (ImageOps.fit(source, size, Image.Resampling.LANCZOS) if chat and name == "big" else source.resize(size, Image.Resampling.LANCZOS)).convert("RGBA")
            if name == "portrait":
                mask = Image.new("L", (size[0] * 4, size[1] * 4))
                ImageDraw.Draw(mask).ellipse((0, 0, mask.width - 1, mask.height - 1), fill=255)
                layer.putalpha(mask.resize(size, Image.Resampling.LANCZOS))
            composition.alpha_composite(layer, (round(x * scale), round(y * scale)))
        if chat:
            # Exact solid frame fill from Figma, full square; Telegram applies its own circle.
            canvas = Image.new("RGBA", (1000, 1000), (255, 236, 185, 255))
            canvas.alpha_composite(composition)
            canvas = canvas.convert("RGB")
        else:
            canvas = Image.new("RGBA", (512, 512))
            canvas.alpha_composite(composition, (16, 512 - 24 - composition.height))
        destination = output / f'{member["login"]}.{"png" if chat else "webp"}'
        if chat:
            canvas.save(destination, "PNG", optimize=True)
        else:
            canvas.save(destination, "WEBP", lossless=True, method=6)
        destination.chmod(0o600)
        assert destination.stat().st_size < (3 * 1024 * 1024 if chat else 512 * 1024)
        manifest.append({"login": member["login"], "birthday": member.get("birthday"), "variant": variant + 1, "bytes": destination.stat().st_size})
    manifest_path = output / "manifest.json" if chat else root / "manifest-balloons.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    print(f"Built {len(manifest)} private balloon portraits; variants: " + str([sum(m["variant"] == n for m in manifest) for n in (1, 2, 3)]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("private/invitation-portraits"))
    parser.add_argument("--roster", type=Path, default=Path("private/production-backup.json"))
    parser.add_argument("--faces", type=Path, default=Path("private/invitation-portrait-faces.json"))
    parser.add_argument("--output", type=Path, default=Path("private/invitation-portraits/assets"))
    parser.add_argument("--chat-avatars", action="store_true", help="Render opaque square avatars from Figma section 3935:1501; supply a separate --output directory")
    args = parser.parse_args()
    if args.chat_avatars and args.output == args.root / "assets":
        parser.error("Use a separate --output directory for chat avatars")
    build(args.root, json.loads(args.roster.read_text())["config"]["members"], json.loads(args.faces.read_text()), args.output, args.chat_avatars)
