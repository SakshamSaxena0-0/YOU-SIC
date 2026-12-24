package local.yousic.player;

import android.content.Context;
import android.os.ParcelFileDescriptor;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A song's lyrics, as the Windows app finds them (main.js getLyrics): a .lrc (or .txt) file with the same
 * name next to the song, else lyrics embedded in its tags. Android only lets the app read .lrc files once it
 * has "All files access"; embedded lyrics always work.
 * Answers {synced: [{t, text}], source} or {text, source}, or null.
 */
final class Lyrics {
    private Lyrics() { }

    private static final Pattern OFFSET = Pattern.compile("^\\[offset:\\s*([+-]?\\d+)\\]", Pattern.CASE_INSENSITIVE);
    private static final Pattern TIME = Pattern.compile("\\[(\\d+):(\\d+(?:\\.\\d+)?)\\]");
    private static final Pattern LRC_HINT = Pattern.compile("[\\[<]\\d+:\\d+");
    /** karaoke lyrics: a <mm:ss.xx> stamp before every word, a singer mark (v1:, v2:, bg:) before each line */
    private static final Pattern WORD_STAMP = Pattern.compile("<\\d+:\\d+(?:[.:]\\d+)?>");
    private static final Pattern VOICE = Pattern.compile("^\\s*(?:v\\d+|bg)\\s*:\\s*", Pattern.CASE_INSENSITIVE);
    private static final Pattern WORD_LINE = Pattern.compile("^\\s*(?:(?:v\\d+|bg)\\s*:\\s*)?<(\\d+):(\\d+(?:\\.\\d+)?)>", Pattern.CASE_INSENSITIVE);
    private static final Pattern HEADER = Pattern.compile("^\\s*\\[[a-zA-Z#]+:[^\\]]*\\]\\s*$");

    /** only the words of a line, as main.js cleanLyric */
    static String clean(String s) {
        if (s == null) return "";
        s = WORD_STAMP.matcher(s).replaceAll("");
        return VOICE.matcher(s).replaceFirst("").replaceAll("\\s{2,}", " ").trim();
    }

    /** plain lyrics: each line cleaned, the LRC header lines ([ti:..], [ar:..]) dropped */
    static String cleanText(String txt) {
        StringBuilder b = new StringBuilder();
        for (String l : txt.split("\\r?\\n")) {
            if (HEADER.matcher(l).matches()) continue;
            b.append(clean(l)).append('\n');
        }
        return b.toString().replaceAll("^\\n+|\\n+$", "");
    }

    static JSONObject get(Context ctx, Library lib, String path) throws Exception {
        if (!lib.has(path)) return null;
        int dot = path.lastIndexOf('.');
        String base = dot > path.lastIndexOf('/') ? path.substring(0, dot) : path;
        for (String ext : new String[]{".lrc", ".LRC", ".txt"}) {
            File f = new File(base + ext);
            if (!f.canRead()) continue;
            String txt = Files.read(f);
            if (txt == null) continue;
            if (txt.startsWith("﻿")) txt = txt.substring(1);
            JSONArray synced = parseLrc(txt);
            return synced.length() > 0 ? new JSONObject().put("synced", synced).put("source", "lrc")
                    : new JSONObject().put("text", cleanText(txt)).put("source", "txt");
        }
        try (ParcelFileDescriptor pfd = lib.open(path); FileInputStream in = new FileInputStream(pfd.getFileDescriptor())) {
            JSONObject l = TagReader.lyrics(in.getChannel());
            if (l == null) return null;
            String text = l.optString("text", null);
            if (text != null && LRC_HINT.matcher(text).find()) {
                JSONArray synced = parseLrc(text);
                if (synced.length() > 0) return new JSONObject().put("synced", synced).put("source", "tag");
            }
            JSONArray tagSynced = l.optJSONArray("synced");
            if (tagSynced != null) {
                List<Object[]> lines = new ArrayList<>();
                for (int i = 0; i < tagSynced.length(); i++) {
                    JSONObject e = tagSynced.getJSONObject(i);
                    lines.add(new Object[]{e.optDouble("t", 0), clean(e.optString("text", ""))});
                }
                return new JSONObject().put("synced", sorted(lines)).put("source", "tag");
            }
            if (text != null) l.put("text", cleanText(text));
            return l.put("source", "tag");
        }
    }

    /** [mm:ss.xx] lines (several stamps per line allowed) and an optional [offset: ms]. */
    static JSONArray parseLrc(String text) throws JSONException {
        List<Object[]> lines = new ArrayList<>();
        double offset = 0;
        for (String raw : text.split("\\r?\\n")) {
            Matcher off = OFFSET.matcher(raw);
            if (off.find()) { offset = Double.parseDouble(off.group(1)) / 1000.0; continue; }
            Matcher m = TIME.matcher(raw);
            List<Double> stamps = new ArrayList<>();
            while (m.find()) stamps.add(Integer.parseInt(m.group(1)) * 60 + Double.parseDouble(m.group(2)) - offset);
            if (stamps.isEmpty()) {   // a word-stamped line with no [mm:ss] starts when its first word does
                Matcher w = WORD_LINE.matcher(raw);
                if (w.find()) stamps.add(Integer.parseInt(w.group(1)) * 60 + Double.parseDouble(w.group(2)) - offset);
            }
            if (stamps.isEmpty()) continue;
            String content = clean(raw.replaceAll("\\[\\d+:\\d+(?:[.:]\\d+)?\\]", ""));
            for (double t : stamps) lines.add(new Object[]{t, content});
        }
        return sorted(lines);
    }

    private static JSONArray sorted(List<Object[]> lines) throws JSONException {
        Collections.sort(lines, (a, b) -> Double.compare((Double) a[0], (Double) b[0]));
        JSONArray out = new JSONArray();
        for (Object[] l : lines) out.put(new JSONObject().put("t", l[0]).put("text", l[1]));
        return out;
    }
}
