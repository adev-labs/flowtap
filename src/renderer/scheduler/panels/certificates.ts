import { ClientCertificate } from '../../../shared/scheduler';
import { createId } from '../../../shared/scheduler-defaults';
import { h, mount } from '../../components/dom';
import { icon } from '../../components/icons';
import { api, store } from '../state';
import { button, confirmDialog, field, filePicker, input, reportError, segmented, toggle } from '../../components/ui';

const SAVE_DELAY_MS = 400;

function newCertificate(): ClientCertificate {
    return { id: createId(), enabled: true, host: '', certPath: '', keyPath: '', pfxPath: '', passphrase: '', caPath: '' };
}

/** A path field with a Choose… button. */
function fileField(label: string, value: string, placeholder: string, title: string, onChange: (path: string) => void): HTMLElement {
    return field(label, filePicker({ value, placeholder, choose: () => api.chooseFile(title), onChange }));
}

/** TLS client certificates by host, for servers that ask the client to prove who it is (mutual TLS). */
export function certificatesDetail(): HTMLElement {
    const list = h('div', { class: 'stack cert-list' });
    let certificates: ClientCertificate[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** The format chosen on each card, before a file is picked. */
    const formats = new Map<string, string>();
    const save = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            api.saveClientCertificates(certificates).catch(reportError);
        }, SAVE_DELAY_MS);
    };

    const card = (certificate: ClientCertificate): HTMLElement => {
        const change = (mutate: (c: ClientCertificate) => void) => { mutate(certificate); save(); };
        const pkcs12 = formats.get(certificate.id) === 'pfx' || !!certificate.pfxPath;
        const files = h('div', { class: 'stack' });
        const renderFiles = (usePfx: boolean) => mount(files, usePfx
            ? fileField('PKCS#12 file', certificate.pfxPath, '~/certs/client.p12', 'Choose a .p12 or .pfx file', path => change(c => { c.pfxPath = path; }))
            : h('div', { class: 'row' },
                fileField('Certificate', certificate.certPath, '~/certs/client.crt', 'Choose the client certificate (PEM)', path => change(c => { c.certPath = path; })),
                fileField('Key', certificate.keyPath, '~/certs/client.key', 'Choose the private key (PEM)', path => change(c => { c.keyPath = path; }))));
        renderFiles(pkcs12);
        return h('div', { class: ['cert-card', !certificate.enabled && 'muted'] },
            h('div', { class: 'cert-card-head' },
                toggle(certificate.enabled, on => change(c => { c.enabled = on; }), ['On', 'Off']),
                h('span', { class: 'spacer' }),
                button('Delete', {
                    small: true, variant: 'ghost', icon: 'trash', onClick: async () => {
                        if (!await confirmDialog(`Delete the certificate for ${certificate.host || 'this host'}? The files stay on disk.`, { title: 'Delete certificate', confirm: 'Delete', danger: true })) return;
                        certificates = certificates.filter(c => c.id !== certificate.id);
                        save();
                        render();
                    }
                })),
            field('Host', input({ value: certificate.host, mono: true, placeholder: 'api.example.com, api.example.com:8443 or *.example.com', onInput: host => change(c => { c.host = host; }) })),
            field('Format', segmented([
                { value: 'pem', label: 'Certificate and key (PEM)' },
                { value: 'pfx', label: 'PKCS#12 (.p12, .pfx)' }
            ], pkcs12 ? 'pfx' : 'pem', format => {
                // Only one format is used, so switching clears the other one's paths.
                formats.set(certificate.id, format);
                change(c => { if (format === 'pfx') { c.certPath = ''; c.keyPath = ''; } else c.pfxPath = ''; });
                renderFiles(format === 'pfx');
            })),
            files,
            h('div', { class: 'row' },
                field('Passphrase', input({ value: certificate.passphrase, type: 'password', placeholder: 'If the key is encrypted', onInput: passphrase => change(c => { c.passphrase = passphrase; }) })),
                fileField('CA certificate', certificate.caPath, 'Optional, for a private CA', 'Choose a CA certificate (PEM)', path => change(c => { c.caPath = path; }))));
    };

    const render = () => mount(list,
        ...(certificates.length
            ? certificates.map(card)
            : [h('p', { class: 'hint' }, 'No certificates yet. Add one for each host that asks for a client certificate.')]),
        h('div', null, button('Add certificate', {
            icon: 'plus', small: true, onClick: () => {
                certificates.push(newCertificate());
                save();
                render();
                const cards = list.querySelectorAll('.cert-card');
                cards[cards.length - 1]?.querySelector<HTMLInputElement>('input.input')?.focus();
            }
        })));

    api.listClientCertificates().then(loaded => { certificates = loaded; render(); }).catch(reportError);
    // A save from another Scheduler page replaces this list, unless an edit here is about to be saved.
    const off = store.on('certificates', detail => {
        if (!list.isConnected) return off();
        if (timer || !detail || detail === JSON.stringify(certificates)) return;
        certificates = JSON.parse(detail) as ClientCertificate[];
        render();
    });
    mount(list, h('p', { class: 'hint' }, 'Loading…'));

    return h('div', { class: 'inspector' },
        h('header', { class: 'inspector-header' },
            h('span', { class: 'node-icon large', style: { '--node-color': '#94a3b8' } }, icon('lock', 16)),
            h('div', { class: 'inspector-heading' },
                h('span', { class: 'eyebrow' }, 'Requests'),
                h('strong', { class: 'title-text' }, 'Client certificates'))),
        h('p', { class: 'hint' }, 'Requests to a listed host present its certificate (mutual TLS). They connect directly with the profile’s cookies, without the profile’s proxy or the traffic inspector. Passphrases are stored encrypted.'),
        list);
}
