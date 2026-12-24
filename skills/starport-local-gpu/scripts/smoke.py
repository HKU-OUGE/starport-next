"""A small CUDA training check for the isolated job service."""
import json
from pathlib import Path

import torch


def main():
    if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
        raise RuntimeError("expected_one_cuda_device")
    torch.manual_seed(42)
    x = torch.randn((128, 4), device="cuda")
    y = x.sum(dim=1, keepdim=True)
    model = torch.nn.Linear(4, 1, device="cuda")
    optimizer = torch.optim.SGD(model.parameters(), lr=0.12)
    losses = []
    for step in range(20):
        optimizer.zero_grad()
        loss = torch.nn.functional.mse_loss(model(x), y)
        loss.backward()
        optimizer.step()
        losses.append(loss.item())
        if step % 5 == 0:
            print(f"step={step} loss={loss.item():.6f}", flush=True)
    if losses[-1] >= losses[0] * 0.2:
        raise RuntimeError("loss_did_not_decrease")
    report = {"steps": len(losses), "initial_loss": losses[0], "final_loss": losses[-1]}
    Path("/output/report.json").write_text(json.dumps(report), encoding="utf-8")
    print("training_complete", flush=True)


if __name__ == "__main__":
    main()
