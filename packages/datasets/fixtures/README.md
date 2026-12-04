# Dataset fixtures

Real rows of the Kaggle CSVs, cut by [`../scripts/make-fixtures.py`](../scripts/make-fixtures.py) so tests and CI run on measured values without the full downloads. Every k-th row is kept, so each sample has its dataset's own class balance. ECG samples are written with 4 significant digits. Nothing here is generated.

| File                                             | Rows                | Source                                                                                                                                                  | License    |
| ------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `healthcare_iot_target_dataset.csv`              | 500 of 5 000        | [ziya07/healthcare-iot-data](https://www.kaggle.com/datasets/ziya07/healthcare-iot-data)                                                                | CC0        |
| `Green_IoT_Edge_Resource_Allocation_Dataset.csv` | 600 of 15 000       | [colabsss/green-iot-edge-resource-dataset](https://www.kaggle.com/datasets/colabsss/green-iot-edge-resource-dataset)                                    | CC0        |
| `mitbih_test.csv`                                | 400 of 21 892 beats | [shayanfazeli/heartbeat](https://www.kaggle.com/datasets/shayanfazeli/heartbeat), from the PhysioNet MIT-BIH Arrhythmia Database (Moody and Mark, 2001) | ODC-By 1.0 |
