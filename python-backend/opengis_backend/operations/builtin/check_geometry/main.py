from opengis_backend.operations.standard import run_cli


if __name__ == "__main__":
    run_cli("check_geometry", input_flag="--input", output_flag="--output")
