/**
 * Cổng phân loại ảnh "có phải phim X-quang ngực thẳng không" bằng MÔ HÌNH (CNN/ONNX/dịch vụ AI nội bộ như ECG_AI).
 * Mặc định KHÔNG có mô hình (trả null) -> chỉ dùng heuristic + OCR. Khi có mô hình, bind lớp thật vào token này trong LabTestModule;
 * trả isChestXray=false với confidence >= 0.5 sẽ làm lần quét bị từ chối (CLASSIFIER_REJECTED). Cổng này tồn tại vì heuristic không
 * phân biệt được CT lát cắt ngực với phim thẳng nếu ảnh không có chữ chú thích.
 */
export abstract class ChestXrayClassifier {
    abstract classify(image: Buffer): Promise<{ isChestXray: boolean; confidence: number } | null>;
}

export class NoopChestXrayClassifier extends ChestXrayClassifier {
    async classify(): Promise<null> {
        return null;
    }
}
