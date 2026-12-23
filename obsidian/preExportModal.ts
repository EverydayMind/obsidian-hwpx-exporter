import { App, Modal, Notice } from 'obsidian';
import { L } from '../src/locale';
import { preExportDecision, type PreExportFacts } from './preExportCheck';
import type { CaptureSwitch } from './captureSelection';

export class PreExportModal extends Modal {
    private settled = false;
    private remember = false;
    private busy = false;
    constructor(app: App, private facts: PreExportFacts, private refresh: () => Promise<PreExportFacts>,
        private enable: (switches: CaptureSwitch[]) => Promise<void>,
        private finish: (result: { proceed: boolean; remember: boolean; digest: string }) => void) { super(app); }
    onOpen(): void { this.render(); }
    onClose(): void {
        this.contentEl.empty();
        if (!this.settled) {
            this.settled = true;
            this.finish({ proceed: false, remember: false, digest: '' });
        }
    }
    private render(): void {
        const el = this.contentEl;
        el.empty();
        const facts = this.facts;
        const decision = preExportDecision(facts);
        el.createEl('h2', { text: L({ ko: `내보내기 전에 확인할 것 ${decision.items.length}개`, en: `${decision.items.length} things to check before export` }) });
        if (facts.missing.length) {
            el.createEl('p', { text: L({ ko: `그림 ${facts.missing.length}개를 찾지 못해 글자로 들어갑니다.`, en: `${facts.missing.length} images could not be found and will appear as text.` }) });
            const list = el.createEl('ul');
            for (const image of facts.missing) list.createEl('li', { text: image || L({ ko: '(경로 없음)', en: '(no path)' }) });
        }
        if (facts.remote.length) {
            el.createEl('p', { text: L({ ko: `웹 주소나 data 그림 ${facts.remote.length}개는 문서에 넣지 않고 글자로 들어갑니다.`, en: `${facts.remote.length} web or data images are not embedded and will appear as text.` }) });
            const list = el.createEl('ul');
            for (const image of facts.remote) list.createEl('li', { text: image.slice(0, 200) });
        }
        for (const hint of new Set(facts.disabled.map(x => x.hint))) {
            const count = facts.disabled.filter(x => x.hint === hint).length;
            el.createEl('p', { text: L({ ko: `${hint} ${count}개가 그림이 아닌 코드 글자로 들어갑니다.`, en: `${count} ${hint} blocks will appear as code text instead of images.` }) });
        }
        if (facts.markers.length) {
            el.createEl('p', { text: L({ ko: `템플릿 marker ${facts.markers.length}개가 오타로 보여 그 서식을 적용하지 않을 수 있습니다.`, en: `${facts.markers.length} template markers look misspelled and their styles may not be applied.` }) });
            const list = el.createEl('ul');
            for (const item of facts.markers) list.createEl('li', { text: item.suggestion ? `${item.marker} → ${item.suggestion}` : item.marker });
        }
        if (facts.inspectionError) el.createEl('p', { text: L({ ko: `템플릿을 검사하지 못했습니다: ${facts.inspectionError}`, en: `Could not inspect the template: ${facts.inspectionError}` }) });
        if (facts.chartCheck?.exceeded) {
            const { limit } = facts.chartCheck;
            el.createEl('p', { text: L({ ko: `Chart Hands는 한 노트에서 차트 ${limit}개까지 그립니다.`, en: `Chart Hands draws up to ${limit} charts per note.` }) });
        }
        if (decision.blocked) {
            const refusals = facts.chartCheck?.staticRefusals;
            const count = refusals?.length ?? facts.charts;
            el.createEl('p', { text: L({ ko: `데이터 차트 ${count}개를 그림으로 만들 수 없어 내보낼 수 없습니다.`, en: `${count} data charts cannot be rendered as images, so export cannot continue.` }) });
            if (refusals?.length) {
                const list = el.createEl('ul');
                for (const { line, reason } of refusals) {
                    list.createEl('li', { text: L({ ko: `chart-hands-static ${line}줄(${reason})`, en: `chart-hands-static at line ${line} (${reason})` }) });
                }
            }
            if (facts.rendererMissing) el.createEl('p', { text: L({ ko: 'Chart Hands의 차트 그림 기능을 찾지 못했습니다. Chart Hands를 켜거나 새 판으로 바꾸세요.', en: "Chart Hands' chart image feature was not found. Turn on or update Chart Hands." }) });
            if (!facts.chartCheck && facts.charts > 10) el.createEl('p', { text: L({ ko: '데이터 차트를 10개 이하로 줄이세요.', en: 'Reduce data charts to 10 or fewer.' }) });
            el.createEl('button', { text: L({ ko: '닫기', en: 'Close' }) }).onclick = () => this.close();
            return;
        }
        const label = el.createEl('label');
        const checkbox = label.createEl('input', { type: 'checkbox' });
        checkbox.checked = this.remember;
        checkbox.onchange = () => { this.remember = checkbox.checked; };
        label.appendText(L({ ko: '이번 세션에서 이 노트의 같은 내용은 다시 묻지 않기', en: 'Do not ask again for the same content in this note during this session' }));
        const proceed = async (enable: boolean): Promise<void> => {
            if (this.busy) return;
            this.busy = true;
            try {
                const latest = await this.refresh();
                if (this.settled) return;
                if (preExportDecision(latest).digest !== decision.digest) { this.facts = latest; this.render(); return; }
                if (enable) await this.enable(decision.switches);
                this.settled = true;
                this.finish({ proceed: true, remember: this.remember, digest: decision.digest });
                this.close();
            } catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
            finally { this.busy = false; }
        };
        if (decision.switches.length) {
            el.createEl('p', { text: L({ ko: '설정이 계속 켜집니다.', en: 'The settings will remain enabled.' }) });
            if (decision.switches.includes('captureThirdPartyRenderers')) el.createEl('p', { text: L({ ko: '다른 플러그인의 코드 블록 렌더러를 실행합니다. 믿을 수 있는 노트에만 켜세요.', en: 'Runs code-block renderers from other plugins. Turn on only for notes you trust.' }) });
            el.createEl('button', { text: L({ ko: '렌더 캡처 켜고 내보내기', en: 'Turn on render capture and export' }) }).onclick = () => { void proceed(true); };
        }
        el.createEl('button', { text: L({ ko: '내보내기', en: 'Export' }) }).onclick = () => { void proceed(false); };
        el.createEl('button', { text: L({ ko: '취소', en: 'Cancel' }) }).onclick = () => this.close();
    }
}
