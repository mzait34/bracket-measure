# Attribution

- **Tooth segmentation model** (`models/tooth-seg.onnx`): YOLO11n-seg (Ultralytics, AGPL-3.0) fine-tuned on the
  **Dentalai** intraoral photo dataset (tooth polygons only), licensed **CC BY 4.0**
  (mirrored at huggingface.co/datasets/Frallex/Teeth_Segmentation_Intraoral). Because the model derives from
  Ultralytics YOLO11, AGPL-3.0 applies to it; commercial use needs an Ultralytics licence.
- **Sample photo** (`samples/frontal.jpg`): from the Dentalai test split, CC BY 4.0.
- **onnxruntime-web** (`vendor/ort/`): MIT, Microsoft.
- **js-aruco2** (`vendor/cv.js`, `vendor/aruco.js`): MIT.
