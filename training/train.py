#!/usr/bin/env python3
"""Fine-tune the locator's sentence-embedding model on description→element pairs.

    python training/train.py [--rows training/out/queries.jsonl] [--out training/out/model]

Input is the output of prepare.mjs: one {anchor, positive, negatives} row per
description, where negatives are the other elements on its page. Most of those
are easy (a footer link is plainly not the "sign in button"), so before
training the base model scores them and each description keeps the
--negatives wrong elements it finds closest: the hard cases ("Log in" vs
"Sign up").

The loss is MultipleNegativesRankingLoss: for each description, the right
element must score above its hard wrong elements *and* above every other
element in the batch, which keeps the model from forgetting easy cases. Each
description is one row, so a page with 60 elements counts no more than one
with 6.

Runs on CPU in a few minutes for the bundled dataset; a GPU is used if present.
"""
from __future__ import annotations

import argparse
import json
import random
from pathlib import Path

HERE = Path(__file__).resolve().parent

# PyTorch weights for the same model the server runs as Xenova/all-MiniLM-L6-v2.
BASE_MODEL = "sentence-transformers/all-MiniLM-L6-v2"


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--rows", type=Path, default=HERE / "out" / "queries.jsonl")
    p.add_argument("--out", type=Path, default=HERE / "out" / "model")
    p.add_argument("--base-model", default=BASE_MODEL)
    p.add_argument("--epochs", type=int, default=10)
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--lr", type=float, default=2e-5)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument(
        "--negatives",
        type=int,
        default=5,
        help="hard wrong elements kept per description, chosen by the base model",
    )
    return p.parse_args()


def load_rows(path: Path) -> list[dict]:
    rows = []
    with path.open(encoding="utf-8") as f:
        for line in f:
            if line.strip():
                r = json.loads(line)
                if r.get("negatives"):
                    rows.append({"anchor": r["anchor"], "positive": r["positive"], "negatives": r["negatives"]})
    if not rows:
        raise SystemExit(f"{path} has no rows; run `node training/prepare.mjs` first")
    return rows


def mine_hard_negatives(model, rows: list[dict], k: int) -> list[dict]:
    """Keep the k wrong elements the model scores closest to each description.

    Returns rows with columns anchor, positive, negative_1 … negative_k (the
    loss reads columns in that order). A page with fewer than k wrong elements
    repeats its hardest ones, since every row needs the same columns; a repeat
    only weights that wrong answer a little more.
    """
    texts = sorted({t for r in rows for t in (r["anchor"], *r["negatives"])})
    vectors = model.encode(texts, normalize_embeddings=True, convert_to_tensor=True, batch_size=128)
    index = {t: i for i, t in enumerate(texts)}

    out = []
    for r in rows:
        anchor = vectors[index[r["anchor"]]]
        scores = (vectors[[index[t] for t in r["negatives"]]] @ anchor).tolist()
        ranked = [t for _, t in sorted(zip(scores, r["negatives"]), key=lambda p: -p[0])][:k]
        row = {"anchor": r["anchor"], "positive": r["positive"]}
        for i in range(k):
            row[f"negative_{i + 1}"] = ranked[i % len(ranked)]
        out.append(row)
    return out


def main() -> None:
    args = parse_args()

    # Imported here so --help works without the heavy dependencies installed.
    from datasets import Dataset
    from sentence_transformers import (
        SentenceTransformer,
        SentenceTransformerTrainer,
        SentenceTransformerTrainingArguments,
        losses,
    )
    from sentence_transformers.training_args import BatchSamplers

    random.seed(args.seed)
    model = SentenceTransformer(args.base_model)
    rows = mine_hard_negatives(model, load_rows(args.rows), args.negatives)
    dataset = Dataset.from_list(rows).shuffle(seed=args.seed)
    print(f"{len(rows)} descriptions, {args.negatives} hard wrong elements each")
    loss = losses.MultipleNegativesRankingLoss(model)

    training_args = SentenceTransformerTrainingArguments(
        output_dir=str(args.out / "checkpoints"),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        learning_rate=args.lr,
        warmup_ratio=0.1,
        seed=args.seed,
        # Two descriptions from one page share elements: one's right answer
        # is the other's wrong one. In one batch, the loss would then mark
        # an element both right and wrong for the same description.
        batch_sampler=BatchSamplers.NO_DUPLICATES,
        save_strategy="no",
        logging_steps=10,
        report_to=[],
    )

    trainer = SentenceTransformerTrainer(model=model, args=training_args, train_dataset=dataset, loss=loss)
    trainer.train()

    args.out.mkdir(parents=True, exist_ok=True)
    model.save(str(args.out))
    print(f"saved fine-tuned model to {args.out}")


if __name__ == "__main__":
    main()
