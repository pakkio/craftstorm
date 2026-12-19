/**
 * @file fsfloaterblockbuilder.cpp
 * @brief Craftstorm: build cubes, megacubes and spheres out of stacked prim blocks,
 *        coloured from an image, with a wireframe preview before anything is rezzed.
 */

#include "llviewerprecompiledheaders.h"

#include "fsfloaterblockbuilder.h"

#include <algorithm>
#include <cmath>

#include "fscommon.h"
#include "llagent.h"
#include "llbutton.h"
#include "llcheckboxctrl.h"
#include "llcombobox.h"
#include "lllineeditor.h"
#include "llglslshader.h"
#include "message.h"
#include "llpanel.h"
#include "llrender.h"
#include "llselectmgr.h"
#include "llspinctrl.h"
#include "lltextbox.h"
#include "lltexturectrl.h"
#include "llviewercontrol.h"
#include "llviewerobject.h"
#include "llviewerobjectlist.h"
#include "llviewerregion.h"
#include "llviewershadermgr.h"
#include "llviewertexture.h"
#include "llviewertexturelist.h"
#include "llvoavatarself.h"
#include "llvolumemessage.h"
#include "llvovolume.h"
#include "llworld.h"
#include "material_codes.h"

namespace
{
// Small expression evaluator for z = f(x,y): + - * / ^, unary minus, parentheses,
// variables x y r (=sqrt(x^2+y^2)), constants pi e, and the usual functions.
class FormulaEval
{
public:
    FormulaEval(const std::string& text) : mS(text) {}

    bool eval(double x, double y, double& out)
    {
        mX = x; mY = y; mPos = 0; mOk = true;
        const double v = expr();
        skip();
        if (!mOk || mPos != mS.size() || !std::isfinite(v))
        {
            return false;
        }
        out = v;
        return true;
    }

private:
    std::string mS;
    size_t mPos = 0;
    double mX = 0, mY = 0;
    bool   mOk = true;

    void skip() { while (mPos < mS.size() && isspace((unsigned char)mS[mPos])) ++mPos; }
    bool eat(char c) { skip(); if (mPos < mS.size() && mS[mPos] == c) { ++mPos; return true; } return false; }

    double expr()
    {
        double v = term();
        for (;;)
        {
            if (eat('+')) v += term();
            else if (eat('-')) v -= term();
            else return v;
        }
    }
    double term()
    {
        double v = unary();
        for (;;)
        {
            if (eat('*')) v *= unary();
            else if (eat('/')) { const double d = unary(); v = (d == 0.0) ? 0.0 : v / d; }
            else return v;
        }
    }
    double unary()
    {
        if (eat('-')) return -unary();
        if (eat('+')) return unary();
        return power();
    }
    double power()
    {
        const double base = primary();
        if (eat('^')) return pow(base, unary());
        return base;
    }
    double primary()
    {
        skip();
        if (mPos >= mS.size()) { mOk = false; return 0; }
        const char c = mS[mPos];
        if (c == '(')
        {
            ++mPos;
            const double v = expr();
            if (!eat(')')) mOk = false;
            return v;
        }
        if (isdigit((unsigned char)c) || c == '.')
        {
            char* end = nullptr;
            const double v = strtod(mS.c_str() + mPos, &end);
            mPos = end - mS.c_str();
            return v;
        }
        if (isalpha((unsigned char)c))
        {
            std::string id;
            while (mPos < mS.size() && (isalnum((unsigned char)mS[mPos]) || mS[mPos] == '_'))
            {
                id += (char)tolower((unsigned char)mS[mPos++]);
            }
            if (eat('('))
            {
                std::vector<double> args;
                if (!eat(')'))
                {
                    do { args.push_back(expr()); } while (eat(','));
                    if (!eat(')')) mOk = false;
                }
                return call(id, args);
            }
            if (id == "x") return mX;
            if (id == "y") return mY;
            if (id == "r") return sqrt(mX * mX + mY * mY);
            if (id == "pi") return 3.14159265358979323846;
            if (id == "e") return 2.71828182845904523536;
        }
        mOk = false;
        return 0;
    }
    double call(const std::string& f, const std::vector<double>& a)
    {
        auto need = [&](size_t n) { if (a.size() != n) mOk = false; return a.size() == n; };
        if (f == "sin" && need(1)) return sin(a[0]);
        if (f == "cos" && need(1)) return cos(a[0]);
        if (f == "tan" && need(1)) return tan(a[0]);
        if (f == "asin" && need(1)) return asin(a[0]);
        if (f == "acos" && need(1)) return acos(a[0]);
        if (f == "atan" && need(1)) return atan(a[0]);
        if (f == "abs" && need(1)) return fabs(a[0]);
        if (f == "sqrt" && need(1)) return a[0] < 0 ? 0 : sqrt(a[0]);
        if (f == "exp" && need(1)) return exp(a[0]);
        if ((f == "ln" || f == "log") && need(1)) return a[0] <= 0 ? 0 : log(a[0]);
        if (f == "floor" && need(1)) return floor(a[0]);
        if (f == "ceil" && need(1)) return ceil(a[0]);
        if (f == "sign" && need(1)) return a[0] > 0 ? 1 : (a[0] < 0 ? -1 : 0);
        if (f == "min" && need(2)) return std::min(a[0], a[1]);
        if (f == "max" && need(2)) return std::max(a[0], a[1]);
        if (f == "atan2" && need(2)) return atan2(a[0], a[1]);
        if (f == "pow" && need(2)) return pow(a[0], a[1]);
        mOk = false;
        return 0;
    }
};

const size_t FS_BLOCKBUILDER_MAX_BLOCKS = 3000;     // hard cap, one prim each
const size_t FS_BLOCKBUILDER_MAX_DRAWN  = 8000;     // wireframe boxes per frame
const S32    FS_BLOCKBUILDER_SENDS_PER_FRAME = 6;
const S32    FS_BLOCKBUILDER_COLORS_PER_FRAME = 20;
const F32    FS_BLOCKBUILDER_SETTLE_SECONDS = 4.f;
const F32    FS_BLOCKBUILDER_LINK_SELECT_TIMEOUT = 8.f;
const F32    FS_BLOCKBUILDER_LINK_SETTLE_SECONDS = 2.f;

struct Cell
{
    S32 i, j, k;
};
}

FSFloaterBlockBuilder* FSFloaterBlockBuilder::sInstance = nullptr;

FSFloaterBlockBuilder::FSFloaterBlockBuilder(const LLSD& key)
    : LLFloater(key)
{
}

FSFloaterBlockBuilder::~FSFloaterBlockBuilder()
{
    if (sInstance == this)
    {
        sInstance = nullptr;
    }
}

bool FSFloaterBlockBuilder::postBuild()
{
    sInstance = this;

    mShapeCombo   = getChild<LLComboBox>("shape_combo");
    mSizeX        = getChild<LLSpinCtrl>("size_x");
    mSizeY        = getChild<LLSpinCtrl>("size_y");
    mSizeZ        = getChild<LLSpinCtrl>("size_z");
    mMegaSize     = getChild<LLSpinCtrl>("mega_size");
    mSamplesX     = getChild<LLSpinCtrl>("samples_x");
    mSamplesY     = getChild<LLSpinCtrl>("samples_y");
    mHeightLevels = getChild<LLSpinCtrl>("height_levels");
    mPoints       = getChild<LLCheckBoxCtrl>("points");
    mSampleWarning = getChild<LLTextBox>("sample_warning");
    mBoxPanel     = getChild<LLPanel>("box_panel");
    mMegaPanel    = getChild<LLPanel>("mega_panel");
    mSpherePanel  = getChild<LLPanel>("sphere_panel");
    mSurfacePanel = getChild<LLPanel>("surface_panel");
    mRadius       = getChild<LLSpinCtrl>("radius");
    mBlockSize    = getChild<LLSpinCtrl>("block_size");
    mLinkBatch    = getChild<LLSpinCtrl>("link_batch");
    mHollow       = getChild<LLCheckBoxCtrl>("hollow");
    mPreviewCheck = getChild<LLCheckBoxCtrl>("preview");
    mRange        = getChild<LLSpinCtrl>("range");
    mPresetCombo  = getChild<LLComboBox>("preset_combo");
    mFormula      = getChild<LLLineEditor>("formula");
    mTemplateLabel = getChild<LLTextBox>("template_label");
    mUseImage     = getChild<LLCheckBoxCtrl>("use_image");
    mAutoLink     = getChild<LLCheckBoxCtrl>("auto_link");
    mTextureCtrl  = getChild<LLTextureCtrl>("texture_ctrl");
    mBuildBtn     = getChild<LLButton>("build_btn");
    mUndoBtn      = getChild<LLButton>("undo_btn");
    mInfo         = getChild<LLTextBox>("info");

    auto changed = [this](LLUICtrl*, const LLSD&) { onParamChanged(); };
    mShapeCombo->setCommitCallback(changed);
    mSizeX->setCommitCallback(changed);
    mSizeY->setCommitCallback(changed);
    mSizeZ->setCommitCallback(changed);
    mMegaSize->setCommitCallback(changed);
    mSamplesX->setCommitCallback(changed);
    mSamplesY->setCommitCallback(changed);
    mHeightLevels->setCommitCallback(changed);
    mPoints->setCommitCallback(changed);
    getChild<LLButton>("auto_samples_btn")->setCommitCallback([this](LLUICtrl*, const LLSD&) { onSuggestSamples(); });
    mRadius->setCommitCallback(changed);
    mBlockSize->setCommitCallback(changed);
    mHollow->setCommitCallback(changed);
    mUseImage->setCommitCallback(changed);
    mTextureCtrl->setCommitCallback([this](LLUICtrl*, const LLSD&) { onTextureChanged(); });
    getChild<LLButton>("center_btn")->setCommitCallback([this](LLUICtrl*, const LLSD&) { onCenterHere(); });
    mBuildBtn->setCommitCallback([this](LLUICtrl*, const LLSD&) { onBuild(); });
    mUndoBtn->setCommitCallback([this](LLUICtrl*, const LLSD&) { onUndo(); });
    mRange->setCommitCallback(changed);
    mFormula->setCommitCallback(changed);
    mPresetCombo->setCommitCallback([this](LLUICtrl*, const LLSD&) { onFormulaPreset(); });
    getChild<LLButton>("use_selected_btn")->setCommitCallback([this](LLUICtrl*, const LLSD&) { onUseSelectedObject(); });
    getChild<LLButton>("clear_template_btn")->setCommitCallback([this](LLUICtrl*, const LLSD&) { onClearTemplate(); });
    onFormulaPreset();

    mUndoBtn->setEnabled(false);
    onCenterHere();
    onParamChanged();
    return true;
}

void FSFloaterBlockBuilder::onClose(bool app_quitting)
{
    if (mTexture.notNull())
    {
        mTexture->forceToSaveRawImage(-1);   // stop keeping the raw image
        mTexture = nullptr;
    }
    mImage = nullptr;
    LLFloater::onClose(app_quitting);
}

void FSFloaterBlockBuilder::onParamChanged()
{
    const S32 shape = mShapeCombo->getCurrentIndex();
    const bool box = shape == SHAPE_BOX;
    const bool mega = shape == SHAPE_MEGACUBE;
    const bool sphere = shape == SHAPE_SPHERE;
    const bool surface = shape == SHAPE_SURFACE;
    // Only the controls of the chosen shape are shown.
    mBoxPanel->setVisible(box);
    mMegaPanel->setVisible(mega);
    mSpherePanel->setVisible(sphere);
    mSurfacePanel->setVisible(surface);
    mHollow->setVisible(!surface);
    mDirty = true;
}

void FSFloaterBlockBuilder::onTextureChanged()
{
    const LLUUID id = mTextureCtrl->getImageAssetID();
    if (id == mImageId)
    {
        return;
    }
    if (mTexture.notNull())
    {
        mTexture->forceToSaveRawImage(-1);
        mTexture = nullptr;
    }
    mImage = nullptr;
    mImageId = id;
    if (id.notNull())
    {
        mTexture = LLViewerTextureManager::getFetchedTexture(id, FTT_DEFAULT, true, LLGLTexture::BOOST_PREVIEW);
        mTexture->forceToSaveRawImage(0, F32_MAX);
    }
    mDirty = true;
}

void FSFloaterBlockBuilder::onCenterHere()
{
    if (!isAgentAvatarValid())
    {
        return;
    }
    // In front of the avatar, resting on the ground; the height is fixed up in regenerate().
    LLVector3 at = gAgent.getAtAxis();
    at.mV[VZ] = 0.f;
    at.normalize();
    const LLVector3 pos_agent = gAgent.getPositionAgent() + at * 4.f;
    mCenterGlobal = gAgent.getPosGlobalFromAgent(pos_agent);
    mHaveCenter = true;
    mDirty = true;
}

void FSFloaterBlockBuilder::onFormulaPreset()
{
    const std::string f = mPresetCombo->getSelectedValue().asString();
    if (!f.empty() && f != "custom")
    {
        mFormula->setText(f);
    }
    mDirty = true;
}

void FSFloaterBlockBuilder::onUseSelectedObject()
{
    LLObjectSelectionHandle sel = LLSelectMgr::getInstance()->getSelection();
    LLViewerObject* obj = sel->getFirstRootObject() ? sel->getFirstRootObject() : sel->getFirstObject();
    if (!obj || obj->getPCode() != LL_PCODE_VOLUME)
    {
        mTemplateLabel->setText(std::string("Select a prim in the world first."));
        return;
    }
    LLVOVolume* vol = static_cast<LLVOVolume*>(obj);
    if (vol->isMesh() || vol->isSculpted() || !vol->getVolume())
    {
        mTemplateLabel->setText(std::string("Mesh and sculpt prims cannot be used as blocks."));
        return;
    }
    mTemplateParams = vol->getVolume()->getParams();
    mTemplateScale = obj->getScale();
    mTemplateMaterial = obj->getMaterial();
    mHaveTemplate = true;
    LLSelectNode* node = sel->getFirstNode();
    mTemplateName = (node && !node->mName.empty()) ? node->mName : std::string("selected prim");
    const F32 biggest = llmax(mTemplateScale.mV[VX], llmax(mTemplateScale.mV[VY], mTemplateScale.mV[VZ]));
    mBlockSize->setValue(llclamp(biggest, 0.05f, 10.f));
    mTemplateLabel->setText("Block shape: " + mTemplateName);
    mDirty = true;
}

void FSFloaterBlockBuilder::onClearTemplate()
{
    mHaveTemplate = false;
    mTemplateLabel->setText(std::string("Block shape: cube"));
    mDirty = true;
}

void FSFloaterBlockBuilder::pollImage()
{
    if (mTexture.isNull() || mImage.notNull())
    {
        return;
    }
    LLImageRaw* raw = mTexture->getRawImage();
    if (raw && raw->getData() && mTexture->getRawImageLevel() == 0 && raw->getWidth() > 0)
    {
        mImage = new LLImageRaw(raw->getData(), raw->getWidth(), raw->getHeight(), raw->getComponents());
        mDirty = true;
    }
}

bool FSFloaterBlockBuilder::sampleImage(F32 u, F32 v, LLColor4& color) const
{
    if (mImage.isNull() || !mUseImage->get())
    {
        color = LLColor4::white;
        return true;
    }
    const S32 w = mImage->getWidth();
    const S32 h = mImage->getHeight();
    const S32 comps = mImage->getComponents();
    const S32 x = llclamp((S32)(u * w), 0, w - 1);
    const S32 y = llclamp((S32)(v * h), 0, h - 1);
    const U8* p = mImage->getData() + ((size_t)y * w + x) * comps;
    if (comps >= 4 && p[3] < 128)
    {
        return false;   // transparent pixel: no block here
    }
    if (comps >= 3)
    {
        color.set(p[0] / 255.f, p[1] / 255.f, p[2] / 255.f, 1.f);
    }
    else
    {
        color.set(p[0] / 255.f, p[0] / 255.f, p[0] / 255.f, 1.f);
    }
    return true;
}

void FSFloaterBlockBuilder::regenerate()
{
    mBlocks.clear();
    mDirty = false;

    const S32 shape = mShapeCombo->getCurrentIndex();
    const F32 bs = llclamp(mBlockSize->get(), 0.05f, 10.f);
    const bool hollow = mHollow->get();

    S32 nx, ny, nz;
    F32 radius = 0.f;
    if (shape == SHAPE_SPHERE)
    {
        radius = llclamp(mRadius->get(), 0.5f, 40.f);
        nx = ny = nz = (S32)ceilf(radius * 2.f);
    }
    else if (shape == SHAPE_MEGACUBE)
    {
        nx = ny = nz = llclamp((S32)mMegaSize->get(), 1, 40);
    }
    else if (shape == SHAPE_SURFACE)
    {
        nx = llclamp((S32)mSamplesX->get(), 2, 120);
        ny = llclamp((S32)mSamplesY->get(), 2, 120);
        nz = llclamp((S32)mHeightLevels->get(), 2, 60);
    }
    else
    {
        nx = llclamp((S32)mSizeX->get(), 1, 60);
        ny = llclamp((S32)mSizeY->get(), 1, 60);
        nz = llclamp((S32)mSizeZ->get(), 1, 60);
    }

    std::vector<S32> col_lo, col_hi;
    mFormulaError = false;
    if (shape == SHAPE_SURFACE)
    {
        const std::string text = mFormula->getText();
        const double range = llclamp(mRange->get(), 0.1f, 1000.f);
        std::vector<double> values((size_t)nx * ny, 0.0);
        double fmin = 1e300, fmax = -1e300;
        FormulaEval eval(text);
        for (S32 j = 0; j < ny && !mFormulaError; ++j)
        for (S32 i = 0; i < nx; ++i)
        {
            const double x = ((i + 0.5) / nx * 2.0 - 1.0) * range;
            const double y = ((j + 0.5) / ny * 2.0 - 1.0) * range;
            double z;
            if (!eval.eval(x, y, z))
            {
                mFormulaError = true;
                break;
            }
            values[(size_t)j * nx + i] = z;
            fmin = std::min(fmin, z);
            fmax = std::max(fmax, z);
        }
        if (mFormulaError)
        {
            updateInfo();
            return;
        }
        // Heights as block levels 0 .. nz-1
        std::vector<S32> level(values.size());
        for (size_t n = 0; n < values.size(); ++n)
        {
            level[n] = (fmax - fmin < 1e-9) ? 0 : (S32)floor((values[n] - fmin) / (fmax - fmin) * (nz - 1) + 0.5);
        }
        col_lo = level;
        col_hi = level;
        const bool points = mPoints->get();
        static const S32 dir[4][2] = { {1, 0}, {-1, 0}, {0, 1}, {0, -1} };
        for (S32 j = 0; j < ny; ++j)
        for (S32 i = 0; i < nx; ++i)
        {
            const size_t me = (size_t)j * nx + i;
            for (const auto& d : dir)
            {
                if (points)
                {
                    break;   // one block per sample: do not join the column to its neighbours
                }
                const S32 ni = i + d[0], nj = j + d[1];
                if (ni < 0 || nj < 0 || ni >= nx || nj >= ny)
                {
                    continue;
                }
                const S32 other = level[(size_t)nj * nx + ni];
                const S32 mid = (level[me] + other) / 2;     // meet halfway
                col_lo[me] = std::min(col_lo[me], mid);
                col_hi[me] = std::max(col_hi[me], mid);
            }
        }
    }

    // Occupancy first, so that "surface" (any empty neighbour) can be told for each block.
    auto inside = [&](S32 i, S32 j, S32 k) -> bool
    {
        if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz)
        {
            return false;
        }
        if (shape == SHAPE_SURFACE)
        {
            const size_t me = (size_t)j * nx + i;
            return k >= col_lo[me] && k <= col_hi[me];
        }
        if (shape == SHAPE_SPHERE)
        {
            const F32 cx = i - (nx - 1) * 0.5f;
            const F32 cy = j - (ny - 1) * 0.5f;
            const F32 cz = k - (nz - 1) * 0.5f;
            return cx * cx + cy * cy + cz * cz <= radius * radius;
        }
        return true;
    };

    const size_t cells = (size_t)nx * ny * nz;
    std::vector<U8> keep(cells, 0);
    auto idx = [&](S32 i, S32 j, S32 k) { return ((size_t)k * ny + j) * nx + i; };

    struct Pending { S32 i, j, k; S32 face; bool surface; };   // face: 0 interior/front, 1 top/bottom, 2 sides(x), 3 front/back(y)
    std::vector<Pending> pending;

    for (S32 k = 0; k < nz; ++k)         // bottom to top: the build order
    for (S32 j = 0; j < ny; ++j)
    for (S32 i = 0; i < nx; ++i)
    {
        if (!inside(i, j, k))
        {
            continue;
        }
        const bool open_z = !inside(i, j, k + 1) || !inside(i, j, k - 1);
        const bool open_x = !inside(i + 1, j, k) || !inside(i - 1, j, k);
        const bool open_y = !inside(i, j + 1, k) || !inside(i, j - 1, k);
        const bool surface = open_x || open_y || open_z;
        if (hollow && !surface)
        {
            continue;
        }
        S32 face = 0;
        if (open_y) face = 3;
        else if (open_x) face = 2;
        else if (open_z) face = 1;
        pending.push_back({ i, j, k, face, surface });
        keep[idx(i, j, k)] = 1;
    }

    const F32 two_pi = 6.2831853f;
    for (const Pending& p : pending)
    {
        const F32 cx = p.i - (nx - 1) * 0.5f;
        const F32 cy = p.j - (ny - 1) * 0.5f;
        const F32 cz = p.k - (nz - 1) * 0.5f;

        F32 u, v;
        if (shape == SHAPE_SPHERE)
        {
            const F32 r = llmax(sqrtf(cx * cx + cy * cy + cz * cz), 0.0001f);
            u = atan2f(cy, cx) / two_pi + 0.5f;
            v = 0.5f - asinf(llclamp(cz / r, -1.f, 1.f)) / 3.1415927f;
        }
        else
        {
            switch (p.face)
            {
            case 1:  u = (p.i + 0.5f) / nx; v = 1.f - (p.j + 0.5f) / ny; break;   // top / bottom
            case 2:  u = (p.j + 0.5f) / ny; v = 1.f - (p.k + 0.5f) / nz; break;   // sides along x
            default: u = (p.i + 0.5f) / nx; v = 1.f - (p.k + 0.5f) / nz; break;   // front / back / interior
            }
        }

        LLColor4 col;
        if (!sampleImage(u, v, col))
        {
            continue;
        }
        Block b;
        b.offset.set(cx * bs, cy * bs, cz * bs);
        b.color = col;
        b.surface = p.surface;
        mBlocks.push_back(b);
    }

    updateInfo();
}

// How many waves the formula has across the chosen range, along x and along y: the extremes found on a fine scan
// of a few lines through the surface, divided by two.
bool FSFloaterBlockBuilder::surfaceCycles(double& cycles_x, double& cycles_y)
{
    const double range = llclamp(mRange->get(), 0.1f, 1000.f);
    FormulaEval eval(mFormula->getText());
    const S32 N = 400;
    const double lines[5] = { -0.8, -0.4, 0.0, 0.4, 0.8 };
    cycles_x = cycles_y = 0.0;
    for (S32 axis = 0; axis < 2; ++axis)
    {
        for (double other : lines)
        {
            S32 extremes = 0;
            double prev = 0.0, prev_d = 0.0;
            for (S32 i = 0; i < N; ++i)
            {
                const double t = (((double)i + 0.5) / N * 2.0 - 1.0) * range;
                double z;
                const bool ok = axis == 0 ? eval.eval(t, other * range, z) : eval.eval(other * range, t, z);
                if (!ok)
                {
                    return false;
                }
                if (i > 0)
                {
                    const double d = z - prev;
                    if (fabs(d) > 1e-9)
                    {
                        if (prev_d != 0.0 && ((d > 0.0) != (prev_d > 0.0)))
                        {
                            ++extremes;
                        }
                        prev_d = d;
                    }
                }
                prev = z;
            }
            double& c = axis == 0 ? cycles_x : cycles_y;
            c = std::max(c, extremes / 2.0);
        }
    }
    return true;
}

void FSFloaterBlockBuilder::updateSampleWarning()
{
    std::string text;
    double cx = 0.0, cy = 0.0;
    if (mShapeCombo->getCurrentIndex() == SHAPE_SURFACE && surfaceCycles(cx, cy))
    {
        const double cycles = std::max(cx, cy);
        // Fewer than about 8 samples per wave makes a wave look like a staircase (or hides it completely).
        if (cycles > 0.5)
        {
            const double per_x = mSamplesX->get() / std::max(cx, 0.5);
            const double per_y = mSamplesY->get() / std::max(cy, 0.5);
            if (per_x < 8.0 || per_y < 8.0)
            {
                text = llformat("Too few samples: about %.0f per wave (the formula has about %.1f waves across the range). Use Suggest samples, or a smaller range.",
                                std::min(per_x, per_y), cycles);
            }
        }
    }
    mSampleWarning->setText(text);
    mSampleWarning->setVisible(!text.empty());
}

void FSFloaterBlockBuilder::onSuggestSamples()
{
    double cx = 0.0, cy = 0.0;
    if (!surfaceCycles(cx, cy))
    {
        return;
    }
    // About 10 samples per wave, at least 12, at most what the panel allows.
    mSamplesX->set((F32)llclamp((S32)ceil(std::max(cx, 1.0) * 10.0), 12, 120));
    mSamplesY->set((F32)llclamp((S32)ceil(std::max(cy, 1.0) * 10.0), 12, 120));
    mDirty = true;
}

void FSFloaterBlockBuilder::updateInfo()
{
    updateSampleWarning();
    const size_t n = mBlocks.size();
    std::string text = llformat("Blocks (prims): %d", (S32)n);
    if (mFormulaError)
    {
        text = "Cannot read the formula. Use x, y, r, pi, e, + - * / ^ and sin cos tan abs sqrt exp ln min max.";
    }
    if (n > FS_BLOCKBUILDER_MAX_BLOCKS)
    {
        text += llformat("  -  over the limit of %d, reduce the size", (S32)FS_BLOCKBUILDER_MAX_BLOCKS);
    }
    else if (mTexture.notNull() && mImage.isNull() && mUseImage->get())
    {
        text += "  -  loading image...";
    }
    mInfo->setText(text);
    mBuildBtn->setEnabled(n > 0 && n <= FS_BLOCKBUILDER_MAX_BLOCKS && mState == BUILD_IDLE && mHaveCenter);
}

LLVector3 FSFloaterBlockBuilder::blockRegionPos(const Block& b) const
{
    LLViewerRegion* region = LLWorld::getInstance()->getRegionFromPosGlobal(mCenterGlobal);
    if (!region)
    {
        region = gAgent.getRegion();
    }
    LLVector3 center = region ? region->getPosRegionFromGlobal(mCenterGlobal) : LLVector3::zero;

    // Lift the whole shape so its lowest block sits on the avatar's ground level.
    F32 min_z = 0.f;
    for (const Block& other : mBlocks)
    {
        min_z = llmin(min_z, other.offset.mV[VZ]);
    }
    const F32 half = llclamp(mBlockSize->get(), 0.05f, 10.f) * 0.5f;
    center.mV[VZ] += (-min_z + half) - 0.9f;     // 0.9: avatar origin is about hip height above the ground
    return center + b.offset;
}

void FSFloaterBlockBuilder::draw()
{
    pollImage();
    if (mDirty)
    {
        regenerate();
    }
    if (mState != BUILD_IDLE)
    {
        pumpBuild();
    }
    LLFloater::draw();
}

//static
void FSFloaterBlockBuilder::renderPreview()
{
    FSFloaterBlockBuilder* self = sInstance;
    if (!self || !self->getVisible() || !self->mPreviewCheck->get() || self->mBlocks.empty() || !self->mHaveCenter)
    {
        return;
    }
    if (self->mState != BUILD_IDLE)
    {
        return;
    }

    LLViewerRegion* region = LLWorld::getInstance()->getRegionFromPosGlobal(self->mCenterGlobal);
    if (!region)
    {
        return;
    }
    const F32 half = llclamp(self->mBlockSize->get(), 0.05f, 10.f) * 0.5f;

    LLGLSLShader* prev_shader = LLGLSLShader::sCurBoundShaderPtr;
    gDebugProgram.bind();
    gGL.getTexUnit(0)->unbind(LLTexUnit::TT_TEXTURE);
    LLGLEnable blend(GL_BLEND);
    LLGLDepthTest depth(GL_TRUE, GL_FALSE);

    gGL.begin(LLRender::LINES);
    size_t drawn = 0;
    for (const Block& b : self->mBlocks)
    {
        if (!b.surface)
        {
            continue;
        }
        if (++drawn > FS_BLOCKBUILDER_MAX_DRAWN)
        {
            break;
        }
        const LLVector3 c = region->getPosAgentFromRegion(self->blockRegionPos(b));
        gGL.color4f(b.color.mV[0], b.color.mV[1], b.color.mV[2], 0.85f);
        const F32 x0 = c.mV[VX] - half, x1 = c.mV[VX] + half;
        const F32 y0 = c.mV[VY] - half, y1 = c.mV[VY] + half;
        const F32 z0 = c.mV[VZ] - half, z1 = c.mV[VZ] + half;
        const LLVector3 v[8] = {
            LLVector3(x0, y0, z0), LLVector3(x1, y0, z0), LLVector3(x1, y1, z0), LLVector3(x0, y1, z0),
            LLVector3(x0, y0, z1), LLVector3(x1, y0, z1), LLVector3(x1, y1, z1), LLVector3(x0, y1, z1) };
        static const S32 edges[12][2] = { {0,1},{1,2},{2,3},{3,0}, {4,5},{5,6},{6,7},{7,4}, {0,4},{1,5},{2,6},{3,7} };
        for (const auto& e : edges)
        {
            gGL.vertex3fv(v[e[0]].mV);
            gGL.vertex3fv(v[e[1]].mV);
        }
    }
    gGL.end();
    gGL.flush();

    gDebugProgram.unbind();
    if (prev_shader)
    {
        prev_shader->bind();
    }
}

void FSFloaterBlockBuilder::onBuild()
{
    if (mState != BUILD_IDLE || mBlocks.empty() || mBlocks.size() > FS_BLOCKBUILDER_MAX_BLOCKS)
    {
        return;
    }
    if (mDirty)
    {
        regenerate();
    }

    mBuildPositions.clear();
    mBuildColors.clear();
    for (const Block& b : mBlocks)
    {
        mBuildPositions.push_back(blockRegionPos(b));
        mBuildColors.push_back(b.color);
    }
    mBuildBlockSize = llclamp(mBlockSize->get(), 0.05f, 10.f);

    // Remember every object that exists now, so the new ones can be told apart afterwards.
    mPreexisting.clear();
    for (S32 i = 0; i < gObjectList.getNumObjects(); ++i)
    {
        LLViewerObject* obj = gObjectList.getObject(i);
        if (obj)
        {
            mPreexisting.insert(obj->getID());
        }
    }

    mSendIndex = 0;
    mState = BUILD_SENDING;
    mBuildBtn->setEnabled(false);
    mUndoBtn->setEnabled(false);
}

void FSFloaterBlockBuilder::sendOneBlock(const LLVector3& region_pos, F32 block_size)
{
    LLViewerRegion* region = LLWorld::getInstance()->getRegionFromPosGlobal(mCenterGlobal);
    if (!region)
    {
        region = gAgent.getRegion();
    }
    if (!region)
    {
        return;
    }

    LLVolumeParams volume_params;
    LLVector3 scale(block_size, block_size, block_size);
    U8 material = LL_MCODE_WOOD;
    if (mHaveTemplate)
    {
        volume_params = mTemplateParams;
        const F32 biggest = llmax(mTemplateScale.mV[VX], llmax(mTemplateScale.mV[VY], mTemplateScale.mV[VZ]));
        scale = mTemplateScale * (biggest > 0.f ? block_size / biggest : 1.f);
        material = mTemplateMaterial;
    }
    else
    {
        volume_params.setType(LL_PCODE_PROFILE_SQUARE, LL_PCODE_PATH_LINE);
        volume_params.setBeginAndEndS(0.f, 1.f);
        volume_params.setBeginAndEndT(0.f, 1.f);
        volume_params.setRatio(1, 1);
        volume_params.setShear(0, 0);
    }

    LLMessageSystem* msg = gMessageSystem;
    msg->newMessageFast(_PREHASH_ObjectAdd);
    msg->nextBlockFast(_PREHASH_AgentData);
    msg->addUUIDFast(_PREHASH_AgentID, gAgent.getID());
    msg->addUUIDFast(_PREHASH_SessionID, gAgent.getSessionID());
    msg->addUUIDFast(_PREHASH_GroupID, FSCommon::getGroupForRezzing());
    msg->nextBlockFast(_PREHASH_ObjectData);
    msg->addU8Fast(_PREHASH_Material, material);
    msg->addU32Fast(_PREHASH_AddFlags, 0);   // not selected: keeps the viewer selection alone
    LLVolumeMessage::packVolumeParams(&volume_params, msg);
    msg->addU8Fast(_PREHASH_PCode, LL_PCODE_VOLUME);
    msg->addVector3Fast(_PREHASH_Scale, scale);
    msg->addQuatFast(_PREHASH_Rotation, LLQuaternion());
    msg->addVector3Fast(_PREHASH_RayStart, region_pos);
    msg->addVector3Fast(_PREHASH_RayEnd, region_pos);
    msg->addU8Fast(_PREHASH_BypassRaycast, (U8)true);
    msg->addU8Fast(_PREHASH_RayEndIsIntersection, (U8)false);
    msg->addU8Fast(_PREHASH_State, 0);
    msg->addUUIDFast(_PREHASH_RayTargetID, LLUUID::null);
    msg->sendReliable(region->getHost());
}

void FSFloaterBlockBuilder::pumpBuild()
{
    switch (mState)
    {
    case BUILD_SENDING:
    {
        for (S32 n = 0; n < FS_BLOCKBUILDER_SENDS_PER_FRAME && mSendIndex < mBuildPositions.size(); ++n, ++mSendIndex)
        {
            sendOneBlock(mBuildPositions[mSendIndex], mBuildBlockSize);
        }
        mInfo->setText(llformat("Rezzing %d / %d ...", (S32)mSendIndex, (S32)mBuildPositions.size()));
        if (mSendIndex >= mBuildPositions.size())
        {
            mWaitTimer.reset();
            mWaitTimer.setTimerExpirySec(FS_BLOCKBUILDER_SETTLE_SECONDS);
            mState = BUILD_WAITING;
        }
        break;
    }
    case BUILD_WAITING:
        if (mWaitTimer.hasExpired())
        {
            collectBuiltObjects();
        }
        break;
    case BUILD_COLORING:
    {
        for (S32 n = 0; n < FS_BLOCKBUILDER_COLORS_PER_FRAME && mColorIndex < mColorQueue.size(); ++n, ++mColorIndex)
        {
            LLViewerObject* obj = gObjectList.findObject(mColorQueue[mColorIndex]);
            if (obj)
            {
                const LLColor4& col = mColorQueueColors[mColorIndex];
                for (S32 te = 0; te < obj->getNumTEs(); ++te)
                {
                    obj->setTEColor(te, col);
                }
                obj->sendTEUpdate();
            }
        }
        mInfo->setText(llformat("Colouring %d / %d ...", (S32)mColorIndex, (S32)mColorQueue.size()));
        if (mColorIndex >= mColorQueue.size())
        {
            mColorQueue.clear();
            mColorQueueColors.clear();
            finishBuild();
        }
        break;
    }
    case BUILD_LINKING:
        pumpLinking();
        break;
    default:
        break;
    }
}

void FSFloaterBlockBuilder::collectBuiltObjects()
{
    // Match every new object of ours to the nearest block position that is still free.
    std::vector<LLViewerObject*> fresh;
    for (S32 i = 0; i < gObjectList.getNumObjects(); ++i)
    {
        LLViewerObject* obj = gObjectList.getObject(i);
        if (obj && !obj->isAvatar() && !obj->getParent() && obj->permYouOwner() && !mPreexisting.count(obj->getID()))
        {
            fresh.push_back(obj);
        }
    }

    mLastBuilt.clear();
    mColorQueue.clear();
    mColorQueueColors.clear();
    std::vector<bool> used(mBuildPositions.size(), false);
    const F32 tol2 = mBuildBlockSize * mBuildBlockSize;
    bool logged = false;

    for (LLViewerObject* obj : fresh)
    {
        const LLVector3 p = obj->getPositionRegion();
        S32 best = -1;
        F32 best_d2 = tol2;
        for (size_t n = 0; n < mBuildPositions.size(); ++n)
        {
            if (used[n])
            {
                continue;
            }
            const F32 d2 = (mBuildPositions[n] - p).magVecSquared();
            if (d2 < best_d2)
            {
                best_d2 = d2;
                best = (S32)n;
            }
        }
        if (!logged)
        {
            logged = true;
            LL_INFOS("BlockBuilder") << "first block: rezzed at " << p << " nearest wanted "
                                     << (best >= 0 ? mBuildPositions[best] : LLVector3::zero) << LL_ENDL;
        }
        if (best < 0)
        {
            continue;
        }
        used[best] = true;
        mLastBuilt.push_back(obj->getID());
        if (mUseImage->get() && mImage.notNull())
        {
            mColorQueue.push_back(obj->getID());
            mColorQueueColors.push_back(mBuildColors[best]);
        }
    }

    LL_INFOS("BlockBuilder") << "built " << mLastBuilt.size() << " of " << mBuildPositions.size() << " blocks" << LL_ENDL;
    mColorIndex = 0;
    if (mColorQueue.empty())
    {
        finishBuild();
    }
    else
    {
        mState = BUILD_COLORING;
    }
}

void FSFloaterBlockBuilder::finishBuild()
{
    if (mAutoLink->get() && mLastBuilt.size() > 1)
    {
        mLinkIndex = 0;
        mLinkSelected = false;
        mState = BUILD_LINKING;
        return;
    }
    mState = BUILD_IDLE;
    mUndoBtn->setEnabled(!mLastBuilt.empty());
    mDirty = true;
}

void FSFloaterBlockBuilder::pumpLinking()
{
    LLSelectMgr* select = LLSelectMgr::getInstance();
    if (mLinkIndex >= mLastBuilt.size())
    {
        select->deselectAll();
        mState = BUILD_IDLE;
        mUndoBtn->setEnabled(!mLastBuilt.empty());
        mDirty = true;
        return;
    }

    if (!mLinkSelected)
    {
        if (mLinkIndex > 0 && !mLinkTimer.hasExpired())
        {
            return;     // previous batch still being linked by the sim
        }
        // Select the next batch; the sim answers with the permissions needed to link.
        std::vector<LLViewerObject*> batch;
        const size_t batch_size = (size_t)llclamp((S32)mLinkBatch->get(), 2, 2000);
        const size_t end = llmin(mLinkIndex + batch_size, mLastBuilt.size());
        for (size_t n = mLinkIndex; n < end; ++n)
        {
            LLViewerObject* obj = gObjectList.findObject(mLastBuilt[n]);
            if (obj)
            {
                batch.push_back(obj);
            }
        }
        select->deselectAll();
        if (batch.size() > 1)
        {
            select->selectObjectAndFamily(batch, true);
            mLinkExpected = batch.size();
            mLinkSelected = true;
            mLinkTimer.reset();
            mLinkTimer.setTimerExpirySec(FS_BLOCKBUILDER_LINK_SELECT_TIMEOUT);
            mInfo->setText(llformat("Linking %d / %d ...", (S32)end, (S32)mLastBuilt.size()));
        }
        else
        {
            mLinkIndex = end;   // nothing to link in this batch
        }
        return;
    }

    // Link only when the whole batch is selected and the sim has sent back every permission
    // record. An empty selection counts as "valid", so the counts have to be checked as well.
    const S32 roots = select->getSelection()->getRootObjectCount();
    const bool ready = roots >= (S32)mLinkExpected && select->selectGetAllRootsValid();
    if (ready || mLinkTimer.hasExpired())
    {
        LL_INFOS("BlockBuilder") << "link batch at " << mLinkIndex << ": expected " << mLinkExpected
                                 << " selected roots " << roots
                                 << " valid=" << select->selectGetAllRootsValid()
                                 << (ready ? "" : " (timed out)") << LL_ENDL;
        if (roots >= 2 && select->selectGetAllRootsValid())
        {
            select->linkObjects();
        }
        else
        {
            LL_WARNS("BlockBuilder") << "not linking this batch: selection incomplete" << LL_ENDL;
        }
        mLinkIndex += (size_t)llclamp((S32)mLinkBatch->get(), 2, 2000);
        mLinkSelected = false;
        mLinkTimer.reset();
        mLinkTimer.setTimerExpirySec(FS_BLOCKBUILDER_LINK_SETTLE_SECONDS);
    }
}

void FSFloaterBlockBuilder::onUndo()
{
    if (mState != BUILD_IDLE || mLastBuilt.empty())
    {
        return;
    }
    LLSelectMgr* select = LLSelectMgr::getInstance();
    select->deselectAll();
    for (const LLUUID& id : mLastBuilt)
    {
        LLViewerObject* obj = gObjectList.findObject(id);
        if (obj)
        {
            select->selectObjectAndFamily(obj, true);
        }
    }
    mLastBuilt.clear();
    mUndoBtn->setEnabled(false);
    select->selectDelete();   // asks for the usual confirmation if needed
}
