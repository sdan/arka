"""Arka's model server: Qwen3-4B-Instruct-2507 behind vLLM's OpenAI-compatible API, on Modal.

Deploy:                 modal deploy deploy/modal_vllm.py
Base URL for Pi/arka:   https://<your-modal-workspace>--arka-vllm-serve.modal.run/v1
Auth:                         Bearer key stored in the Modal secret `arka-vllm` (VLLM_API_KEY);
                              the same key is in ~/.config/arka/modal-vllm-key and ~/.pi/agent/models.json.

It scales to zero after 10 idle minutes, so it costs nothing between runs; the first request after
that waits for a cold start (about 1-2 minutes once the weights are cached in the volume).
"""

import os
import subprocess

import modal

MODEL = "Qwen/Qwen3-4B-Instruct-2507"
MAX_MODEL_LEN = 65_536  # weights ~8 GB + ~9 GB KV cache at full length fits one 24 GB A10G
PORT = 8000

image = (
    modal.Image.from_registry("nvidia/cuda:12.8.1-devel-ubuntu22.04", add_python="3.12")
    .entrypoint([])
    # vLLM 0.11.0 breaks on transformers 5.x (Qwen2Tokenizer.all_special_tokens_extended was removed); pin 4.57.
    .uv_pip_install("vllm==0.11.0", "transformers==4.57.1")
)

hf_cache = modal.Volume.from_name("arka-hf-cache", create_if_missing=True)
vllm_cache = modal.Volume.from_name("arka-vllm-cache", create_if_missing=True)

app = modal.App("arka-vllm")


@app.function(
    image=image,
    gpu="A10G",
    secrets=[modal.Secret.from_name("arka-vllm")],
    volumes={"/root/.cache/huggingface": hf_cache, "/root/.cache/vllm": vllm_cache},
    scaledown_window=10 * 60,
    timeout=24 * 60 * 60,
)
@modal.concurrent(max_inputs=16)
@modal.web_server(port=PORT, startup_timeout=15 * 60)
def serve():
    subprocess.Popen(
        [
            "vllm", "serve", MODEL,
            "--host", "0.0.0.0",
            "--port", str(PORT),
            "--api-key", os.environ["VLLM_API_KEY"],
            "--max-model-len", str(MAX_MODEL_LEN),
            "--gpu-memory-utilization", "0.92",
            "--enable-auto-tool-choice",
            "--tool-call-parser", "hermes",  # Qwen3's tool-call format
        ]
    )
