import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { LabResultDetectionOrchestrator, NOTIFY_RISK_LEVELS } from '../orchestrators/lab-result-detection.orchestrator';
import { LabResultSubmittedEvent, LAB_RESULT_SUBMITTED_EVENT } from '../events/lab-result-submitted.event';
import { LabAlertGateway } from '../lab-alert.gateway';
import { LabCompletionNotificationService } from '../../lab-completion/lab-completion-notification.service';
import { NotificationDispatcherService } from '../../notification/notification-dispatcher.service';
import { NARRATIVE_NOTIFY_SEVERITIES } from '../detectors/narrative-critical.scanner';
import { TtlKeySet } from '../detectors/narrative-alert-dedupe';

/**
 * Lắng nghe 'lab-result.submitted' và điều phối xử lý nền (không block API nhập kết quả):
 *   1. Detection rule-based -> đồng bộ ResultValueAlert -> push realtime -> thông báo critical_value_alert cho bác sĩ.
 *   2. Nếu lần nộp này đưa encounter vào 'awaiting_review' -> thông báo hoàn tất.
 * Mỗi bước catch + log riêng — lỗi bước này không làm hỏng bước kia.
 */
@Injectable()
export class LabResultDetectionListener {
    private readonly logger = new Logger(LabResultDetectionListener.name);
    /** Chống thông báo lặp cho cùng 1 phát hiện trong văn bản (detection chạy lại mỗi lần lưu/sửa/ký). */
    private readonly narrativeNotified = new TtlKeySet();

    constructor(
        private readonly orchestrator: LabResultDetectionOrchestrator,
        private readonly alertGateway: LabAlertGateway,
        private readonly completionNotificationService: LabCompletionNotificationService,
        private readonly dispatcher: NotificationDispatcherService,
    ) {}

    @OnEvent(LAB_RESULT_SUBMITTED_EVENT, { async: true })
    async handleLabResultSubmitted(event: LabResultSubmittedEvent): Promise<void> {
        await this.runDetection(event.labResultId);
        if (event.notifyCompletion) {
            await this.runCompletionNotification(event.labResultId);
        }
    }

    private async runDetection(resultId: string): Promise<void> {
        try {
            const { results, newAlerts, narrativeFlags, encounterId, doctorUserId } = await this.orchestrator.run(resultId);
            const abnormalCount = results.filter((r) => r.isAbnormal).length;
            this.logger.log(`Detection xong cho kết quả ${resultId}: ${abnormalCount}/${results.length} bất thường`);

            this.alertGateway.pushAlertUpdate({
                labResultId: resultId,
                encounterId,
                totalValues: results.length,
                abnormalCount,
                results,
                narrativeFlags,
            });

            if (doctorUserId) {
                for (const alert of newAlerts.filter((a) => NOTIFY_RISK_LEVELS.includes(a.riskLevel))) {
                    await this.dispatcher.dispatch(
                        {
                            recipient: { userId: doctorUserId },
                            notificationType: 'critical_value_alert',
                            referenceType: 'result_value_alert',
                            referenceId: alert.alertId,
                            title: 'Cảnh báo giá trị cận lâm sàng nguy kịch',
                            content: `Chỉ số '${alert.parameterName}' ở mức nguy kịch (lượt khám ${encounterId}). Cần xem xét ngay.`,
                        },
                        ['in_app'],
                    );
                }
            }

            await this.notifyNarrativeFlags(resultId, encounterId, doctorUserId, narrativeFlags);
        } catch (err) {
            this.logger.error(`Detection thất bại cho kết quả ${resultId}: ${(err as Error).message}`, (err as Error).stack);
        }
    }

    /**
     * Thông báo bác sĩ về phát hiện nguy kịch trong VĂN BẢN (không có ResultValue nên không có ResultValueAlert).
     * Dùng notificationType 'critical_value_alert' với referenceType 'diagnostic_result' (referenceId = resultId).
     */
    private async notifyNarrativeFlags(
        resultId: string,
        encounterId: string,
        doctorUserId: string | null,
        flags: Awaited<ReturnType<LabResultDetectionOrchestrator['run']>>['narrativeFlags'],
    ): Promise<void> {
        const notifiable = flags.filter((f) => NARRATIVE_NOTIFY_SEVERITIES.includes(f.severity));
        if (notifiable.length === 0) return;
        if (!doctorUserId) {
            this.logger.warn(`Kết quả ${resultId} có ${notifiable.length} phát hiện nguy kịch trong văn bản nhưng chưa xác định được bác sĩ chỉ định để thông báo.`);
            return;
        }
        for (const f of notifiable) {
            const key = `${resultId}:${f.field}:${f.code}:${f.severity}:${f.certainty}`;
            if (!this.narrativeNotified.markIfNew(key)) continue;
            try {
                await this.dispatcher.dispatch(
                    {
                        recipient: { userId: doctorUserId },
                        notificationType: 'critical_value_alert',
                        referenceType: 'diagnostic_result',
                        referenceId: resultId,
                        title: 'Cảnh báo phát hiện nguy kịch trong mô tả kết quả',
                        content:
                            `${f.label}${f.certainty === 'suspected' ? ' (nghi ngờ/chưa loại trừ)' : ''} — mức ${f.severity} — ` +
                            `trong ${f.field === 'findings' ? 'mô tả' : 'kết luận'}: "${f.excerpt.slice(0, 160)}" (lượt khám ${encounterId}). Cần xem xét ngay.`,
                    },
                    ['in_app'],
                );
            } catch (err) {
                this.narrativeNotified.forget(key); // cho phép thử lại ở lần detection sau
                this.logger.error(`Gửi thông báo narrative thất bại (${key}): ${(err as Error).message}`);
            }
        }
    }

    private async runCompletionNotification(resultId: string): Promise<void> {
        try {
            await this.completionNotificationService.notifyForResult(resultId);
        } catch (err) {
            this.logger.error(`Gửi thông báo hoàn tất thất bại cho kết quả ${resultId}: ${(err as Error).message}`, (err as Error).stack);
        }
    }
}
