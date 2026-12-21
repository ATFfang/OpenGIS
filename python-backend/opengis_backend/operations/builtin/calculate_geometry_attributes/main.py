from opengis_backend.operations.standard import run_cli


if __name__ == "__main__":
    run_cli("calculate_geometry_attributes", input_flag="--input", output_flag="--output")
