# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "torch==2.9.1",
#   "torchvision==0.24.1",
#   "transformers==4.57.6",
#   "numpy==2.2.6",
#   "onnxruntime==1.23.2",
#   "pillow==13.0.0",
# ]
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# torchvision = { index = "pytorch-cpu" }
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# ///
import base64
import io
import json
import os
import sys
from pathlib import Path

import numpy as np
import onnxruntime
import torch
from huggingface_hub import snapshot_download
from PIL import Image
from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor

DETECTOR = "IDEA-Research/grounding-dino-base"
DETECTOR_REVISION = "12bdfa3120f3e7ec7b434d90674b3396eccf88eb"
SEGMENTER = "onnx-community/sam2.1-hiera-large-ONNX"
SEGMENTER_REVISION = "f77aa0cb60f91ab60413af243026a393424ab069"
SAM_FILES = ("vision_encoder_quantized.onnx", "prompt_encoder_mask_decoder.onnx")
PROMPTS = (
    "person. face. hair. hat. jacket. dress. hand. animal. cat. dog. bird. flower. tree. plant. grass. sky. cloud. mountain. water. road.",
    "building. window. door. bridge. railing. stairs. wall. floor. container. pipe. tank. machine. vehicle. bicycle. lamp. chair. table. screen. laptop. book.",
    "skyscrapers. high-rise building. buildings. tall tower. skyline. fog. low clouds. street lights.",
    "text heading. text block. text label. button. sidebar. search box. chart. table. diagram. icon. image panel. code block. toolbar. menu.",
)
INTERFACE = set(PROMPTS[-1].removesuffix(".").split(". ")) - {"table"}
INTERFACE_DETAILS = (
    "navigation bar. tab bar. status bar. scrollbar. checkbox. dialog box. "
    "text line. document page. flowchart node. arrow."
)
SCENE_DETAILS = "sign. logo. fence. roof. antenna. balcony. glasses. helmet. backpack. wheel. rock. branch."
FORM_DETAILS = (
    "cube. geometric solid. rectangular block. polygon. cast shadow. paper. pencil sketch. drawing."
)
INTERFACE.update(INTERFACE_DETAILS.removesuffix(".").split(". "))
REGION_LIMIT = 28
UI_LABEL_LIMIT = 8
PEOPLE = {"person", "face", "hair", "hat", "jacket", "dress", "hand", "glasses", "helmet"}
VEGETATION = {"flower", "tree", "plant", "grass", "branch"}
STRUCTURES = {
    "building",
    "buildings",
    "skyscrapers",
    "high-rise building",
    "tall tower",
    "window",
    "door",
    "bridge",
    "railing",
    "stairs",
    "wall",
    "floor",
    "fence",
    "roof",
    "antenna",
    "balcony",
}


def model_path(variable, name, revision, files):
    if directory := os.environ.get(variable):
        return Path(directory)
    cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    local = cache / "airi-docs" / "image-inspection" / "models" / revision
    if local.is_dir():
        return local
    return Path(snapshot_download(name, revision=revision, allow_patterns=files))


def area(box):
    return (box[2] - box[0]) * (box[3] - box[1])


def overlap(a, b):
    width = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    height = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    intersection = width * height
    return intersection / (area(a) + area(b) - intersection)


def prompt_detections(processor, detector, image, prompt, threshold):
    args = processor(images=image, text=prompt, return_tensors="pt")
    with torch.inference_mode():
        result = detector(**args)
    result = processor.post_process_grounded_object_detection(
        result,
        args.input_ids,
        threshold=threshold,
        text_threshold=0.22,
        target_sizes=[(image.height, image.width)],
    )[0]
    vocabulary = set(prompt.removesuffix(".").split(". "))
    for coords, score, label in zip(
        result["boxes"].tolist(), result["scores"].tolist(), result["text_labels"], strict=True
    ):
        if label not in vocabulary:
            continue
        box = [
            round(min(max(0, point), bound), 2) for point, bound in zip(coords, image.size * 2, strict=True)
        ]
        if box[2] - box[0] >= 6 and box[3] - box[1] >= 6:
            yield box, score, label


def deliverable(image, box, label):
    w, h = image.size
    if label in INTERFACE and area(box) > w * h * 0.65:
        return False
    return label != "button" or (box[3] - box[1] <= h * 0.1 and box[2] - box[0] <= w * 0.3)


def detail_views(image):
    w, h = image.size
    if w >= 2.4 * h:
        span = round(w * 0.62)
        return [(0, 0, span, h), (w - span, 0, w, h)]
    if h >= 2.4 * w:
        span = round(h * 0.62)
        return [(0, 0, w, span), (0, h - span, w, h)]
    span_w, span_h = round(0.64 * w), round(0.64 * h)
    return [(left, top, left + span_w, top + span_h) for top in (0, h - span_h) for left in (0, w - span_w)]


def add_details(image, selected, processor, detector):
    image_area = image.width * image.height
    local = [label for box, _, label in selected if area(box) <= 0.45 * image_area]
    if len(selected) == REGION_LIMIT or (len(local) >= 5 and len(set(local)) >= 4):
        return
    ui_hints = set(local) & (INTERFACE - {"search box", "button", "icon"})
    prompt = INTERFACE_DETAILS if ui_hints else SCENE_DETAILS
    full = (0, 0, *image.size)
    passes = [(full, prompt)]
    if not ui_hints:
        passes.append((full, FORM_DETAILS))
    if max(image.size) >= 384:
        passes.extend(
            (window, prompt)
            for window in detail_views(image)
            if min(window[2] - window[0], window[3] - window[1]) >= 192
        )
    candidates = []
    forms = []
    for window, vocabulary in passes:
        left, top, right, bottom = window
        view = image if window == full else image.crop(window)
        for box, score, label in prompt_detections(processor, detector, view, vocabulary, 0.29):
            if vocabulary == FORM_DETAILS:
                forms.append((box, score, label))
            x1, y1, x2, y2 = box
            # Overlap between views gives a second chance to boxes cut by an internal edge.
            if (
                (left and x1 <= 2)
                or (top and y1 <= 2)
                or (right < image.width and x2 >= view.width - 2)
                or (bottom < image.height and y2 >= view.height - 2)
                or area(box) > 0.45 * image_area
            ):
                continue
            box = [x1 + left, y1 + top, x2 + left, y2 + top]
            if deliverable(image, box, label):
                candidates.append((box, score, label))
    form_labels = {label for _, score, label in forms if score >= 0.33}
    if "cast shadow" in form_labels and form_labels & {"cube", "rectangular block", "geometric solid"}:
        # Conflicting UI names are ambiguous on artwork; replace only the same localized shape.
        selected[:] = [
            (box, score, label)
            for box, score, label in selected
            if label not in INTERFACE | {"table"}
            or not any(strength >= 0.33 and overlap(box, other) > 0.72 for other, strength, _ in forms)
        ]
    known = {label for _, _, label in selected}
    limit = min(REGION_LIMIT, len(selected) + 8)
    counts = {}
    for box, score, label in sorted(candidates, key=lambda entry: (entry[2] in known, -entry[1])):
        if counts.get(label, 0) >= 3 or any(
            overlap(box, old) > (0.55 if label == previous else 0.72) for old, _, previous in selected
        ):
            continue
        if label in INTERFACE and sum(previous == label for _, _, previous in selected) >= UI_LABEL_LIMIT:
            continue
        selected.append((box, score, label))
        counts[label] = counts.get(label, 0) + 1
        if len(selected) == limit:
            break


def detect(image, threads):
    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    model = model_path(
        "AIRI_IMAGE_DETECTOR", DETECTOR, DETECTOR_REVISION, ["*.json", "*.txt", "model.safetensors"]
    )
    processor = AutoProcessor.from_pretrained(model, local_files_only=True)
    detector = AutoModelForZeroShotObjectDetection.from_pretrained(model, local_files_only=True).eval()
    detections = [
        detection
        for prompt in PROMPTS
        for detection in prompt_detections(
            processor, detector, image, prompt, 0.23 if prompt.startswith("skyscrapers.") else 0.27
        )
    ]
    selected = []
    counts = {}
    for box, score, label in sorted(detections, key=lambda result: -result[1]):
        # Ineligible detections must not occupy a slot or suppress another class.
        if not deliverable(image, box, label) or (
            label in INTERFACE and counts.get(label, 0) >= UI_LABEL_LIMIT
        ):
            continue
        if any(overlap(box, item[0]) > (0.55 if label == item[2] else 0.82) for item in selected):
            continue
        selected.append((box, score, label))
        counts[label] = counts.get(label, 0) + 1
        if len(selected) == REGION_LIMIT:
            break
    add_details(image, selected, processor, detector)
    # Local objects appear before large background surfaces.
    return sorted(selected, key=lambda entry: (area(entry[0]) > image.width * image.height * 0.16, -entry[1]))


def masks(image, detections, threads):
    files = [f"onnx/{name}{suffix}" for name in SAM_FILES for suffix in ("", "_data")]
    model = model_path("AIRI_IMAGE_SEGMENTER", SEGMENTER, SEGMENTER_REVISION, files) / "onnx"
    session = onnxruntime.SessionOptions()
    session.intra_op_num_threads = threads
    session.inter_op_num_threads = 1
    encoder, decoder = [
        onnxruntime.InferenceSession(model / name, session, providers=["CPUExecutionProvider"])
        for name in SAM_FILES
    ]
    pixels = np.asarray(image.resize((1024, 1024), Image.Resampling.BILINEAR), dtype=np.float32) / 255
    pixels = (pixels - np.float32([0.485, 0.456, 0.406])) / np.float32([0.229, 0.224, 0.225])
    embeddings = encoder.run(None, {"pixel_values": pixels.transpose(2, 0, 1)[None]})
    scale = np.float32([1024 / image.width, 1024 / image.height] * 2)
    for box, _, _ in detections:
        iou, logits, _ = decoder.run(
            None,
            {
                "input_boxes": np.float32([[box]]) * scale,
                "input_points": np.empty((1, 1, 0, 2), dtype=np.float32),
                "input_labels": np.empty((1, 1, 0), dtype=np.int64),
                **{f"image_embeddings.{index}": data for index, data in enumerate(embeddings)},
            },
        )
        best = int(iou[0, 0].argmax())
        if iou[0, 0, best] < 0.6:
            yield {}
            continue
        prediction = Image.fromarray(logits[0, 0, best]).resize(image.size, Image.Resampling.BILINEAR)
        silhouette = Image.fromarray((np.asarray(prediction) > 0).astype(np.uint8) * 255)
        mask_box = silhouette.getbbox()
        if mask_box is None:
            yield {}
            continue
        alpha = silhouette.crop(mask_box)
        alpha.thumbnail((238, 238), Image.Resampling.LANCZOS)
        texture = Image.new("RGBA", alpha.size, "white")
        texture.putalpha(alpha)
        payload = io.BytesIO()
        texture.save(payload, format="PNG", optimize=True)
        yield {"maskBox": mask_box, "mask": base64.b64encode(payload.getvalue()).decode("ascii")}


def family(label):
    if label in INTERFACE:
        return "interface"
    if label in PEOPLE:
        return "person"
    if label in VEGETATION:
        return "vegetation"
    if label in STRUCTURES:
        return "structure"
    if label in {"lamp", "screen"}:
        return "illumination"
    return "object"


def main():
    image = Image.open(sys.stdin.buffer).convert("RGB")
    threads = min(8, len(os.sched_getaffinity(0))) if hasattr(os, "sched_getaffinity") else 6
    detections = detect(image, threads)
    silhouettes = masks(image, [entry for entry in detections if entry[2] not in INTERFACE], threads)
    regions = [
        {
            "id": str(i),
            "label": label.upper(),
            "family": family(label),
            "box": box,
            **({} if label in INTERFACE else next(silhouettes)),
        }
        for i, (box, _, label) in enumerate(detections)
    ]
    print(
        json.dumps(
            {"version": 1, "viewport": image.size, "crop": [0, 0, 1, 1], "regions": regions, "relations": []}
        )
    )


if __name__ == "__main__":
    main()
