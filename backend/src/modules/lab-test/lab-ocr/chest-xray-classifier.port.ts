/**
 * Cổng phân loại ảnh "có phải phim X-quang ngực thẳng không" bằng MÔ HÌNH (VLM / CNN / dịch vụ AI).
 * Mặc định KHÔNG có mô hình (trả null) -> chỉ dùng heuristic + OCR. Khi có mô hình, bind lớp thật vào token này trong LabTestModule;
 * trả isChestXray=false với confidence >= 0.5 sẽ làm lần quét bị từ chối (CLASSIFIER_REJECTED). Cổng này tồn tại vì heuristic không
 * phân biệt được CT lát cắt ngực với phim thẳng nếu ảnh không có chữ chú thích.
 */
export type MedicalImageType = 'CHEST_XRAY' | 'ECHOCARDIOGRAM' | 'INVALID';
export type ChestXrayView = 'PA' | 'AP' | 'LATERAL' | 'UNKNOWN';

export interface ChestXrayClassification {
    /** true khi là phim ngực thẳng (CHEST_XRAY và không phải phim nghiêng). */
    isChestXray: boolean;
    /** 0–1, do mô hình tự báo cáo -> chỉ là tín hiệu tham khảo, không phải xác suất đã hiệu chuẩn. */
    confidence: number;
    imageType?: MedicalImageType;
    view?: ChestXrayView;
}

export abstract class ChestXrayClassifier {
    abstract classify(image: Buffer): Promise<ChestXrayClassification | null>;

    /** true khi có mô hình thật đang bật -> classify()=null nghĩa là "không kiểm tra được", không phải "không có mô hình". */
    get enabled(): boolean {
        return false;
    }
}

export class NoopChestXrayClassifier extends ChestXrayClassifier {
    async classify(): Promise<null> {
        return null;
    }
}
