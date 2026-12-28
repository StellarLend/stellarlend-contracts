TARGET ?= wasm32v1-none

default: build

test:
	cargo test

build:
	cargo build --target $(TARGET) --release

clean:
	cargo clean

fmt:
	cargo fmt

check:
	cargo check
